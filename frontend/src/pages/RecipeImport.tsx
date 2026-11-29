import { stripMarkdown } from '../lib/markdown';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import AppLayout from '../components/AppLayout';
import CatalogSearchBox from '../components/CatalogSearchBox';
import { useStore } from '../store/app.store';
import { listLanguages } from '../lib/languages';
import { useLanguages } from '../hooks/useLanguages';
import { apiFetch } from '../lib/api';
import { tryParseStructuredText, TemplateParseResult } from '../services/recipeTemplateParser';
import { extractRecipeFromHtml } from '../services/recipeStructuredData';
import { fetchPageHtml } from '../services/pageFetcher';
import { readMigrationFile, MIGRATION_SOURCE_LABELS, type MigrationResult } from '../services/migration/adapters';
import { planBulkImport, runBulkImport, type BulkPlan, type BulkProgress, type BulkImportSummary } from '../services/migration/bulkImport';
import { extractPdfText } from '../services/migration/pdfText';
import { readImageText, ocrLanguageFor, OCR_MODEL_MB, type OcrProgress } from '../services/migration/ocr';
import { proposeMatches, ProposedMatches } from '../services/matchSuggestions';
import { matchUnitId, type MatchSuggestion } from '../lib/fuzzyMatch';
import { defaultResolution, mergeSuggestions, newRowName, removeAt, shiftIndexKeys, shiftIndexSet, type Resolution } from '../lib/importMatching';

/** What POST /api/ingredients/ai-name answers per item. */
interface IngredientNaming {
  key: string;
  name: string;
  parent: string | null;
  parentId: string | null;
  translations: Array<{ lang: string; text: string }>;
}
import { repairIngredientAmount } from '../lib/ingredientAmount';
import { formatDurationWith } from '../lib/duration';
import { checkMediaForProvider } from '../lib/llmMedia';
import { matchStepIngredients, linkIngredientsInText, normalizeName } from '../lib/stepRefs';
import { substituteRowOf } from '../lib/importSubstitutes';
import { linkEntitiesInText, resolveRegions, verifiedMentions, ingredientMentionNames, ingredientsNamedInText } from '../lib/importLinking';
import { isAreaResult } from '../lib/geocodeTypes';

interface MatchedIngredient {
  ingredientId: string;
  ingredientName: string;
  confidence: number;
  isNew: boolean;
  unitId?: string;
  quantity?: number;
  quantityText?: string;
  notes?: string;
  groupName?: string | null;
  isOptional?: boolean;
}

interface MatchedTool {
  toolId: string;
  toolName: string;
  isNew: boolean;
}

interface BundleImportResult {
  recipeIds: string[];
  matchedIngredients: MatchedIngredient[];
  matchedTools: MatchedTool[];
  warnings: string[];
}

interface Category {
  id: string;
  name: string;
  translated_name?: string | null;
}

interface Unit {
  id: string;
  symbol: string;
  name: string;
}

/** The file's bytes as bare base64 (no `data:` prefix).
 *
 *  FileReader.readAsDataURL rather than a manual walk over an ArrayBuffer:
 *  btoa() on a big binary string blows the argument limit somewhere north
 *  of a few hundred kilobytes, and a video is orders of magnitude past
 *  that. */
/** What joins two scanned pages into one document for the text parser. A
 *  blank line, so the parser sees a paragraph break rather than an
 *  ingredient running into a heading. */
const PAGE_SEPARATOR = '\n\n';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(i18n.t('import.readFileFailed')));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma === -1 ? result : result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Browsers leave `type` empty for plenty of files picked from disk, and
 *  every provider needs a real MIME type on the content block, so fall back
 *  to the extension rather than sending an empty string the provider will
 *  reject.
 *
 *  Module scope, not inside the component, and deliberately: the capability
 *  check that calls this runs inside a useMemo during render, so a `const`
 *  declared further down the component body would be in its temporal dead
 *  zone and throw on the first file selection. */
function mimeTypeOf(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const byExt: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic',
    pdf: 'application/pdf',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', flac: 'audio/flac', aac: 'audio/aac',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  };
  return byExt[ext] ?? '';
}

export default function RecipeImport() {
  const { t } = useTranslation();
  const { languages } = useLanguages();
  const navigate = useNavigate();
  const contentLang = useStore((s) => s.contentLang);
  const RAW_TEXT_TEMPLATE = t('import.rawTextTemplate');
  const JSON_TEMPLATE = t('import.rawTextTemplateJson');
  const [sourceType, setSourceType] = useState<'url' | 'text' | 'file' | 'scan'>('url');
  const [inputVal, setInputVal] = useState('');
  const [parsing, setParsing] = useState(false);
  const [matching, setMatching] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [templateCopied, setTemplateCopied] = useState(false);
  const [templateFormat, setTemplateFormat] = useState<'text' | 'json'>('text');
  const [fetchingPage, setFetchingPage] = useState(false);
  const rawTextRef = React.useRef<HTMLTextAreaElement>(null);
  const [elapsedMs, setElapsedMs] = useState(0);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [importingFile, setImportingFile] = useState(false);
  const [fileResult, setFileResult] = useState<BundleImportResult | null>(null);

  // Migration from another app: detected on file selection, so the button
  // can say what it is about to do before it does it.
  const [migration, setMigration] = useState<MigrationResult | null>(null);
  const [bulkPlan, setBulkPlan] = useState<BulkPlan | null>(null);
  const [bulkProgress, setBulkProgress] = useState<BulkProgress | null>(null);
  const [bulkSummary, setBulkSummary] = useState<BulkImportSummary | null>(null);
  const [detecting, setDetecting] = useState(false);
  // A LIST: a recipe printed across two cookbook pages is two photographs
  // of one recipe, and making the user import it twice and merge by hand
  // was the single most common thing the scan tab could not do.
  const [scanFiles, setScanFiles] = useState<File[]>([]);
  const scanFile = scanFiles[0] ?? null;
  const [scanning, setScanning] = useState(false);
  const [scanStage, setScanStage] = useState<string | null>(null);
  // Handing the file itself to the model, rather than OCR'ing it first.
  const [analysing, setAnalysing] = useState(false);
  const [planning, setPlanning] = useState(false);

  // ── Parsed-but-not-yet-matched draft (from AI or the local parser), plus
  // the interactive Review Matches step's state ─────────────────────────
  const [draft, setDraft] = useState<TemplateParseResult | null>(null);
  const [suggestions, setSuggestions] = useState<ProposedMatches | null>(null);
  const [ingredientRes, setIngredientRes] = useState<Resolution[]>([]);
  const [toolRes, setToolRes] = useState<Resolution[]>([]);
  const [techniqueNames, setTechniqueNames] = useState<string[]>([]);
  const [techniqueRes, setTechniqueRes] = useState<Resolution[]>([]);
  const [categories, setCategories] = useState<Category[] | null>(null);
  const [searchQuery, setSearchQuery] = useState<{ kind: 'ingredient' | 'tool' | 'technique'; index: number; query: string } | null>(null);
  // AI naming for ingredients the review will create: the catalog-style
  // English name, the "variety of" parent and a name per language, keyed
  // by the draft ingredient's index. Suggestions only — the name stays
  // editable, and an edited name is translated again on create.
  const [naming, setNaming] = useState<Record<number, IngredientNaming>>({});
  const [namingPending, setNamingPending] = useState<Set<number>>(new Set());
  // Why naming failed, per row — it used to fail silently, which looked
  // exactly like "the AI has no translation for this".
  const [namingError, setNamingError] = useState<Record<number, string>>({});
  const namingGeneration = useRef(0);

  // Which language the review step matches and searches the catalogs in.
  //
  // It used to be the app's content language, full stop — so an Italian
  // recipe imported by someone browsing in English was scored against the
  // catalog's base English names, which is how "sale" came back proposing
  // "Sage" (75%) and "zucchero" proposing "Zucchini" (63%). The parser
  // already reports the recipe's own language; using it is the difference
  // between a review step you skim and one you redo by hand.
  const [matchLang, setMatchLang] = useState<string>(contentLang || 'en');
  // Set when the parser named a language SmartChef has no catalog language
  // for at all (say a Portuguese recipe). Nothing sensible can be guessed
  // there, so the review step asks instead of silently matching against a
  // language the recipe isn't in.
  const [detectedUnsupportedLang, setDetectedUnsupportedLang] = useState<string | null>(null);
  const [rematching, setRematching] = useState(false);

  // Which LLM provider Smart Import will actually use, so the waiting panel
  // can stop telling a Gemini/Anthropic/OpenAI user that their import "runs
  // on a local model with no GPU acceleration" and may "take several
  // minutes" — untrue for a cloud provider, and the opposite of reassuring
  // when the call in fact takes seconds.
  //
  // One endpoint covers both runtimes: /api/auth/llm-config is served by the
  // backend in server mode and by localRouter.ts's dispatchAuth in
  // standalone. `null` means "not known" (the request failed, or hasn't
  // landed yet) and deliberately shows NO note at all — an unproven claim
  // about how long this takes is worse than silence.
  const [llmProvider, setLlmProvider] = useState<string | null>(null);
  const runsLocalModel = llmProvider === 'ollama';

  useEffect(() => {
    let cancelled = false;
    apiFetch('/api/auth/llm-config')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && typeof json?.data?.provider === 'string') setLlmProvider(json.data.provider);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // No real token-level progress signal is available without streaming the
  // LLM response over the wire, so this is honest indeterminate feedback:
  // an animated bar that eases toward ~90% (never claims to be "done" before
  // it actually is) plus an elapsed-time counter and rotating status text,
  // so a multi-minute CPU-inference wait doesn't look like a stalled spinner.
  useEffect(() => {
    if (!parsing) { setElapsedMs(0); return; }
    const start = Date.now();
    const interval = setInterval(() => setElapsedMs(Date.now() - start), 250);
    return () => clearInterval(interval);
  }, [parsing]);

  const PARSE_STATUS_MESSAGES = [
    t('import.status1'),
    t('import.status2'),
    t('import.status3'),
    t('import.status4'),
    t('import.status5'),
    t('import.status6'),
  ];
  const elapsedSec = elapsedMs / 1000;
  // Both curves were tuned for CPU-only Ollama, where a parse takes minutes.
  // A cloud provider answers in seconds, so on those the bar used to still
  // be showing ~10% and the status text still on its first message when the
  // recipe was already parsed. Same easing, time constant matched to the
  // provider — cloud is a guess at "a few seconds", not a promise, which is
  // why it still eases to 90% rather than claiming completion.
  const timeConstantSec = runsLocalModel ? 45 : 8;
  const parseProgressPct = Math.min(90, 90 * (1 - Math.exp(-elapsedSec / timeConstantSec)));
  const parseStatusText = PARSE_STATUS_MESSAGES[Math.min(
    Math.floor(elapsedSec / (runsLocalModel ? 4 : 1.5)),
    PARSE_STATUS_MESSAGES.length - 1
  )];
  const formatElapsed = (ms: number) => {
    const s = Math.floor(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };

  // Grow the box to its content, in JS rather than CSS.
  //
  // The obvious `field-sizing: content` is inert in the desktop build —
  // Electron 25 is Chromium 114 and that property landed in 123 — which is
  // exactly where this was reported: a 25-line template opening in a fixed
  // 20rem box, showing about half of itself and reading as a partial
  // template rather than a scrolled one. Capped at 65vh, after which it
  // scrolls (with the themed scrollbar).
  useEffect(() => {
    const el = rawTextRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.65))}px`;
  }, [inputVal, sourceType]);

  const activeTemplate = templateFormat === 'json' ? JSON_TEMPLATE : RAW_TEXT_TEMPLATE;

  // Exactly the check handleStartImport() makes before deciding whether to
  // call the server at all (tryParseStructuredText → local parse, or the
  // LLM). Running it here as the user types is what lets the button below
  // stop calling itself an "AI transformation" for input the app parses
  // itself — the old label promised an LLM round-trip for pasted template
  // text that never touched one.
  const parsesLocally = useMemo(
    () => (sourceType === 'text' && inputVal.trim() ? tryParseStructuredText(inputVal) !== null : false),
    [sourceType, inputVal],
  );

  // Whether on-device reading has anything to work with: OCR reads pixels
  // and the PDF path reads a text layer, so audio and video have to route
  // through the model instead.
  // Whether the configured provider can read the chosen file at all.
  // null when nothing is selected.
  const mediaCheck = useMemo(
    () =>
      scanFiles.length
        // Checked against the TOTAL, because every provider's ceiling is
        // per-request: three photos that each pass on their own can still
        // be refused together, and learning that after the upload is the
        // bad version of finding out.
        ? checkMediaForProvider(
            mimeTypeOf(scanFiles[0]),
            scanFiles.reduce((sum, f) => sum + f.size, 0),
            llmProvider,
          )
        : null,
    [scanFiles, llmProvider],
  );

  /** Whether the configured provider can read what was chosen. When it
   *  can, the AI route leads: it reads handwriting, two-column layouts and
   *  a photo taken at an angle, none of which OCR handles, and it produces
   *  a structured recipe in one step instead of a wall of text to fix by
   *  hand. OCR leads only when it is the route that will actually work. */
  const aiLeads = scanFiles.length > 0 && mediaCheck?.ok === true;

  const scanIsReadable = useMemo(() => {
    if (!scanFile) return true;
    const type = scanFile.type || '';
    return type.startsWith('image/') || type === 'application/pdf' || /\.(pdf|jpe?g|png|webp|gif|heic|bmp|tiff?)$/i.test(scanFile.name);
  }, [scanFile]);

  /** Several files are pages of one recipe, which only makes sense for
   *  images — two voice notes are two recordings. Mirrors the parser's own
   *  assertMediaListSupported() so the refusal happens before the upload. */
  const multiPageValid = useMemo(
    () => scanFiles.length <= 1 || scanFiles.every((f) => (f.type || '').startsWith('image/')),
    [scanFiles],
  );

  const useTemplate = () => {
    setSourceType('text');
    setInputVal(activeTemplate);
  };
  const copyTemplate = async () => {
    try {
      await navigator.clipboard.writeText(activeTemplate);
      setTemplateCopied(true);
      setTimeout(() => setTemplateCopied(false), 2000);
    } catch {
      // clipboard unavailable — user can still use the "Use Template" button
    }
  };

  const resetDraft = () => {
    namingGeneration.current++;
    setNaming({});
    setNamingPending(new Set());
    setDraft(null);
    setSuggestions(null);
    setIngredientRes([]);
    setToolRes([]);
    setTechniqueNames([]);
    setTechniqueRes([]);
    setSearchQuery(null);
  };

  // Cached per language, not once: the "recipe language" selector above the
  // matches is allowed to change after the categories have been fetched,
  // and a cache with no language in its key would keep serving the list
  // that was loaded first.
  const categoriesLang = useRef<string | null>(null);

  // `lang` is passed explicitly by callers that have just chosen a language:
  // beginReview()/changeMatchLang() call setMatchLang() and then matching in
  // the same tick, so reading `matchLang` here would be the previous render's
  // value, and the list would be cached under (and then discarded for) the
  // wrong language, leaving the "new" rows' category select empty.
  const loadCategoriesOnce = async (lang: string = matchLang): Promise<Category[]> => {
    if (categories && categoriesLang.current === lang) return categories;
    try {
      const res = await apiFetch(`/api/ingredients/categories?lang=${encodeURIComponent(lang)}`);
      if (!res.ok) throw new Error(`categories ${res.status}`);
      const json = await res.json();
      const cats: Category[] = json.data || [];
      setCategories(cats);
      categoriesLang.current = lang;
      return cats;
    } catch {
      // Left unset (not cached as []) so the next attempt retries.
      return [];
    }
  };

  // Safety net: a row that defaults to "new" has its radio already checked,
  // so clicking it fires no change event. Load whenever one is in play.
  const anyNewResolution = ingredientRes.some((r) => r.choice === 'new');
  useEffect(() => {
    if (anyNewResolution && (!categories || categoriesLang.current !== matchLang)) {
      void loadCategoriesOnce(matchLang);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyNewResolution, matchLang, categories]);

  // Runs the same matching step regardless of how `d` was produced (AI or
  // the local template/JSON parser) — the whole point of splitting parsing
  // from matching is that this step behaves identically either way.
  const beginReview = async (rawDraft: TemplateParseResult) => {
    // Repair badly-split amounts before anything else sees the draft.
    // This is the one place both producers meet (the local template parser
    // above and the AI response below), so the AI path — which is the one
    // that actually produced "quantity: 1, notes: '/2'" for "½ carota" in
    // this library — gets fixed here rather than needing the model to
    // behave. See lib/ingredientAmount.ts.
    // A tool a step uses belongs in the recipe's tool list too, so the
    // review matches it and the recipe-level link exists: the union.
    const allTools = [...new Set([...rawDraft.tools, ...rawDraft.steps.flatMap((s) => s.tools ?? [])])];
    const d: TemplateParseResult = {
      ...rawDraft,
      tools: allTools,
      ingredients: rawDraft.ingredients.map((ing) => {
        const repaired = repairIngredientAmount(ing);
        return {
          ...ing,
          // The draft type uses `undefined` for "absent"; the repair helper
          // accepts either, so normalize on the way back in.
          quantity: repaired.quantity ?? undefined,
          notes: repaired.notes ?? undefined,
        };
      }),
    };
    setDraft(d);

    // The parser reports the recipe's own language; prefer it over the app's
    // content language, which says what the *reader* browses in, not what
    // the recipe is written in.
    const detected = d.language?.trim().toLowerCase() || null;
    const supported = detected && listLanguages().some((l) => l.code === detected) ? detected : null;
    setDetectedUnsupportedLang(detected && !supported ? detected : null);
    const lang = supported || contentLang || 'en';
    setMatchLang(lang);

    setMatching(true);
    setError(null);
    try {
      await runMatching(d, lang);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
      resetDraft();
    } finally {
      setMatching(false);
    }
  };

  /** Scores the draft's names against the catalogs in `lang`. Split out of
   *  beginReview() so changing the language selector can redo just this
   *  part, without re-parsing (which for a cloud provider costs money and
   *  for a local one costs minutes). */
  const runMatching = async (d: TemplateParseResult, lang: string) => {
    const ingredientNames = d.ingredients.map((i) => i.name);
    const toolNames = d.tools;
    const techNames = [...new Set(d.steps.flatMap((s) => s.techniques ?? []))];
    // The library entry the model said each ingredient corresponds to, if
    // any. Scored as an EXTRA probe alongside the recipe's own wording,
    // never instead of it: the claim is already known to name a real row
    // (dropUnknownCatalogNames ran in the parser), but naming a real row
    // is not the same as being right about it, so both opinions reach the
    // user. Tools and techniques need none of this — the model writes the
    // catalog name straight into those arrays, which are scored as-is.
    const claims = d.ingredients.map((i) => i.catalogName?.trim() || null);
    const probes = [...new Set([...ingredientNames, ...claims.filter((c): c is string => !!c)])];
    const matches = await proposeMatches(probes, toolNames, techNames, lang || undefined);
    // Re-keyed by the recipe's wording so everything downstream — the
    // review rows, the confidence lookup in handleConfirmAndCreate — keeps
    // addressing suggestions by the same key it always has.
    const byIngredientName: Record<string, MatchSuggestion[]> = {};
    d.ingredients.forEach((ing, i) => {
      const claim = claims[i];
      byIngredientName[ing.name] = mergeSuggestions(
        matches.ingredients[ing.name] ?? [],
        claim ? matches.ingredients[claim] ?? [] : []
      );
    });
    setSuggestions({ ...matches, ingredients: byIngredientName });
    setIngredientRes(ingredientNames.map((n) => defaultResolution(byIngredientName[n] || [])));
    setToolRes(toolNames.map((n) => defaultResolution(matches.tools[n] || [])));
    setTechniqueNames(techNames);
    setTechniqueRes(techNames.map((n) => defaultResolution(matches.techniques[n] || [])));
    if (ingredientNames.some((n) => defaultResolution(byIngredientName[n] || []).choice === 'new')) {
      void loadCategoriesOnce(lang);
    }
    void requestNaming(d, ingredientNames
      .map((n, i) => (defaultResolution(byIngredientName[n] || []).choice === 'new' ? i : -1))
      .filter((i) => i >= 0));
  };

  /** Asks the AI how the catalog should name the ingredients about to be
   *  created. Best effort and silent on failure (no provider reachable,
   *  or server mode, which has no such route): the rows then just keep the
   *  recipe's own wording as the suggested name. */
  const requestNaming = async (d: TemplateParseResult, indices: number[], retry = false) => {
    // `retry` re-asks for rows whose request was cancelled by a removal:
    // they are pending by definition, and the state this closure sees is
    // from before the removal, so the usual guards would skip them.
    const todo = indices.filter((i) => (retry || (!naming[i] && !namingPending.has(i))) && d.ingredients[i]?.name?.trim());
    if (!todo.length) return;
    const generation = namingGeneration.current;
    setNamingPending((prev) => new Set([...prev, ...todo]));
    setNamingError((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !todo.includes(Number(k)))));
    const fail = (reason: string) => {
      if (generation !== namingGeneration.current) return;
      setNamingError((prev) => ({ ...prev, ...Object.fromEntries(todo.map((i) => [i, reason])) }));
    };
    try {
      const res = await apiFetch('/api/ingredients/ai-name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: todo.map((i) => ({ key: String(i), text: d.ingredients[i].name })) }),
        timeoutMs: 650_000,
      });
      if (generation !== namingGeneration.current) return;
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        fail(String(body?.error ?? res.status));
        return;
      }
      const json = await res.json();
      const rows: IngredientNaming[] = Array.isArray(json.data) ? json.data : [];
      setNaming((prev) => ({ ...prev, ...Object.fromEntries(rows.map((r) => [Number(r.key), r])) }));
    } catch (err) {
      console.warn('AI ingredient naming unavailable:', err);
      fail(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation === namingGeneration.current) {
        setNamingPending((prev) => {
          const next = new Set(prev);
          todo.forEach((i) => next.delete(i));
          return next;
        });
      }
    }
  };

  // Dropping a review row. Everything the save reads is addressed by index
  // (the parallel resolution arrays) or by name (steps, suggestions), so
  // the index-keyed pieces move together and the name-keyed ones need
  // nothing: a step that mentioned a removed tool or ingredient just stops
  // linking to it at save time.
  const removeIngredient = (index: number) => {
    if (!draft) return;
    const nextDraft = { ...draft, ingredients: removeAt(draft.ingredients, index) };
    const nextPending = shiftIndexSet(namingPending, index);
    // An in-flight naming request carries pre-removal indices; discard it
    // and ask again for the rows still waiting, under their new indices.
    namingGeneration.current++;
    setSearchQuery(null);
    setDraft(nextDraft);
    setIngredientRes((prev) => removeAt(prev, index));
    setNaming((prev) => shiftIndexKeys(prev, index));
    setNamingPending(new Set());
    if (nextPending.size) void requestNaming(nextDraft, [...nextPending], true);
  };

  const removeTool = (index: number) => {
    if (!draft) return;
    setSearchQuery(null);
    setDraft({ ...draft, tools: removeAt(draft.tools, index) });
    setToolRes((prev) => removeAt(prev, index));
  };

  const removeTechnique = (index: number) => {
    setSearchQuery(null);
    setTechniqueNames((prev) => removeAt(prev, index));
    setTechniqueRes((prev) => removeAt(prev, index));
  };

  const removeStep = (index: number) => {
    if (!draft) return;
    setDraft({
      ...draft,
      steps: removeAt(draft.steps, index).map((s, i) => ({ ...s, stepNumber: i + 1 })),
    });
  };

  /** Re-scores everything in a different language. Every resolution is
   *  rebuilt from the new suggestions, which does discard manual picks —
   *  intentionally: the picks were made against names in the wrong
   *  language, so keeping them would be keeping the mistakes the language
   *  change exists to undo. */
  const changeMatchLang = async (lang: string) => {
    if (!draft || lang === matchLang) return;
    setMatchLang(lang);
    setSearchQuery(null);
    setRematching(true);
    setError(null);
    try {
      await runMatching(draft, lang);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
    } finally {
      setRematching(false);
    }
  };

  // Arriving from Discover with ?url=… : fill the address and start straight
  // away, so "Import to gallery" on a title is one click, not three.
  const [searchParams] = useSearchParams();
  const prefillUrl = useRef(searchParams.get('url'));
  const [autoStart, setAutoStart] = useState(false);
  useEffect(() => {
    const url = prefillUrl.current;
    if (!url) return;
    prefillUrl.current = null;
    setSourceType('url');
    setInputVal(url);
    setAutoStart(true);
  }, []);
  useEffect(() => {
    if (!autoStart) return;
    setAutoStart(false);
    void handleStartImport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart]);

  const handleStartImport = async () => {
    setError(null);
    resetDraft();
    if (sourceType === 'text') {
      const local = tryParseStructuredText(inputVal);
      if (local) {
        await beginReview(local);
        return;
      }
    }

    // Most recipe sites publish the recipe as schema.org JSON-LD for
    // Google's rich results. Reading that is instant and exact, so it runs
    // before the model — the LLM path below is for pages that carry none.
    //
    // Failures here are deliberately NOT fatal: an unreachable page, a bot
    // wall or a site with no structured data all just fall through to the
    // existing behaviour rather than turning a working import into an error.
    if (sourceType === 'url' && inputVal.trim()) {
      setFetchingPage(true);
      try {
        const html = await fetchPageHtml(inputVal.trim());
        const structured = extractRecipeFromHtml(html, inputVal.trim());
        if (structured) {
          setFetchingPage(false);
          await beginReview(structured);
          return;
        }
      } catch (err) {
        console.warn('Structured-data import unavailable, falling back to AI:', err);
      } finally {
        setFetchingPage(false);
      }
    }

    setParsing(true);
    try {
      const res = await apiFetch('/api/recipes/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: inputVal, inputType: sourceType, lang: contentLang || undefined }),
        // LLM parsing on CPU-only inference can take minutes — well above
        // apiFetch's default 10s native timeout. Backend itself allows up
        // to 600s for the Ollama call; stay just above that.
        timeoutMs: 650_000,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || t('import.importFailed'));
      await beginReview(json.data as TemplateParseResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
    } finally {
      setParsing(false);
    }
  };

  const runSearch = async (kind: 'ingredient' | 'tool' | 'technique', query: string): Promise<MatchSuggestion[]> => {
    if (!query.trim()) return [];
    const path = kind === 'ingredient' ? '/api/ingredients' : kind === 'tool' ? '/api/tools' : '/api/techniques';
    // `lang` does two things here, and the row mapping below only worked
    // because of one of them: it makes the catalog search the translated
    // name (so "burro" finds Butter at all), and it makes translated_name
    // present so the result is LABELLED in the app's language. Without it
    // the `r.translated_name || r.name` fallback silently always took the
    // English branch.
    const langParam = matchLang ? `&lang=${encodeURIComponent(matchLang)}` : '';
    const res = await apiFetch(`${path}?q=${encodeURIComponent(query)}${langParam}`);
    const json = await res.json();
    const rows: Array<{ id: string; name: string; translated_name?: string | null }> = json.data || [];
    return rows.slice(0, 8).map((r) => ({ id: r.id, name: r.translated_name || r.name, score: 1 }));
  };

  const handleConfirmAndCreate = async () => {
    if (!draft) return;
    setCreating(true);
    setError(null);
    try {
      const unitsRes = await apiFetch('/api/units');
      const unitsJson = await unitsRes.json();
      const units: Unit[] = unitsJson.data || [];
      const yieldUnitId = draft.yield ? matchUnitId(draft.yield.unit, units) : undefined;

      const matchedIngredients: MatchedIngredient[] = [];
      // Two rows resolving to the same new name ("Egg" twice) become one
      // ingredient, and a suggested parent created earlier in this same
      // import can still be linked.
      const createdIngredientIds = new Map<string, string>();
      for (let i = 0; i < draft.ingredients.length; i++) {
        const ing = draft.ingredients[i];
        const resolution = ingredientRes[i];
        let ingredientId: string;
        let isNew = false;
        if (resolution?.choice === 'existing') {
          ingredientId = resolution.id;
        } else {
          const catId = resolution?.categoryId || (await loadCategoriesOnce())[0]?.id;
          if (!catId) throw new Error(t('import.pickCategoryFor', { name: ing.name }));
          const suggested = naming[i];
          const newName = newRowName(resolution, suggested?.name ?? ing.name);
          const already = createdIngredientIds.get(newName.toLowerCase());
          if (already) {
            ingredientId = already;
          } else {
            // The suggestion's translations only fit the suggested name; a
            // name the user typed over it is translated afresh on create.
            const useSuggestion = !!suggested && suggested.name === newName;
            const parentIngredientId = useSuggestion
              ? suggested.parentId ?? (suggested.parent ? createdIngredientIds.get(suggested.parent.toLowerCase()) ?? null : null)
              : null;
            const createRes = await apiFetch('/api/ingredients', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(useSuggestion
                ? { name: newName, categoryId: catId, translations: suggested.translations, parentIngredientId }
                : { name: newName, categoryId: catId, autoTranslate: true }),
              timeoutMs: useSuggestion ? undefined : 650_000,
            });
            const createJson = await createRes.json();
            if (!createRes.ok) throw new Error(typeof createJson.error === 'string' ? createJson.error : t('import.couldNotCreate', { name: newName }));
            ingredientId = createJson.data.id;
            createdIngredientIds.set(newName.toLowerCase(), ingredientId);
          }
          isNew = true;
        }
        matchedIngredients.push({
          ingredientId,
          ingredientName: resolution?.choice === 'existing' ? resolution.name : newRowName(resolution, naming[i]?.name ?? ing.name),
          confidence: resolution?.choice === 'existing' ? (suggestions?.ingredients[ing.name]?.find((s) => s.id === ingredientId)?.score ?? 1) : 1,
          isNew,
          unitId: matchUnitId(ing.unit, units),
          quantity: ing.quantity,
          quantityText: ing.quantityText,
          notes: ing.notes,
          groupName: ing.groupName ?? null,
          isOptional: ing.isOptional === true,
        });
      }

      const matchedTools: MatchedTool[] = [];
      const toolIdByName = new Map<string, string>();
      for (let i = 0; i < draft.tools.length; i++) {
        const name = draft.tools[i];
        const resolution = toolRes[i];
        let toolId: string;
        let isNew = false;
        if (resolution?.choice === 'existing') {
          toolId = resolution.id;
        } else {
          const createRes = await apiFetch('/api/tools', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: newRowName(resolution, name) }),
          });
          const createJson = await createRes.json();
          if (!createRes.ok) throw new Error(typeof createJson.error === 'string' ? createJson.error : t('import.couldNotCreate', { name }));
          toolId = createJson.data.id;
          isNew = true;
        }
        matchedTools.push({ toolId, toolName: resolution?.choice === 'existing' ? resolution.name : newRowName(resolution, name), isNew });
        toolIdByName.set(normalizeName(name), toolId);
      }

      const techniqueIdByName = new Map<string, string>();
      for (let i = 0; i < techniqueNames.length; i++) {
        const name = techniqueNames[i];
        const resolution = techniqueRes[i];
        let techniqueId: string;
        if (resolution?.choice === 'existing') {
          techniqueId = resolution.id;
        } else {
          const createRes = await apiFetch('/api/techniques', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: newRowName(resolution, name) }),
          });
          const createJson = await createRes.json();
          if (!createRes.ok) throw new Error(typeof createJson.error === 'string' ? createJson.error : t('import.couldNotCreate', { name }));
          techniqueId = createJson.data.id;
        }
        techniqueIdByName.set(normalizeName(name), techniqueId);
      }

      // For turning a step's prose into {{tool:…}} / {{tech:…}} references:
      // each entity with every wording it may appear under.
      //
      // The model names tools and techniques in English while the prose is in
      // the recipe's language, so an existing entity is also linked under every
      // name the library knows it by (translation and synonyms).
      const libraryNames = async (path: string): Promise<Map<string, string[]>> => {
        try {
          const rows: Array<{ id: string; name: string; translated_name?: string | null; synonyms?: string[] | null }> = (await (await apiFetch(path)).json()).data ?? [];
          return new Map(rows.map((r) => [r.id, [r.name, r.translated_name, ...(r.synonyms ?? [])].filter((n): n is string => !!n)]));
        } catch {
          return new Map();
        }
      };
      const [libTools, libTechniques] = await Promise.all([libraryNames('/api/tools'), libraryNames('/api/techniques')]);
      const toolLinkTargets = matchedTools.map((m, i) => ({ id: m.toolId, names: [draft.tools[i], m.toolName, ...(libTools.get(m.toolId) ?? [])] }));
      const techLinkTargets = techniqueNames.map((n, i) => {
        const id = techniqueIdByName.get(normalizeName(n)) as string;
        return {
          id,
          names: [n, techniqueRes[i]?.choice === 'existing' ? techniqueRes[i].name : newRowName(techniqueRes[i], n), ...(libTechniques.get(id) ?? [])],
        };
      }).filter((x) => !!x.id);

      // Where the dish comes from. Geocoding is best-effort and mirrors what
      // RegionPicker does when a place is typed in by hand.
      const { regions, regionCoords } = await resolveRegions(draft.regions, async (q) => {
        const res = await apiFetch(`/api/geocode?q=${encodeURIComponent(q)}&shape=1`);
        if (!res.ok) return null;
        const hit = (await res.json()).data;
        return hit ? { lat: hit.lat, lng: hit.lng, ...(isAreaResult(hit) ? { shape: hit.shape } : {}) } : null;
      }, contentLang || 'en');

      // The ingredient rows as the steps will see them: same order as the
      // `ingredients` array built below, so a step's sortOrder means the
      // same thing on both sides. Matched by the name the MODEL used (the
      // draft's own wording, which is what it copied into each step) rather
      // than the library name it resolved to, which can differ — "farina
      // multicereali" matching an existing "Farina integrale" row.
      const draftIngredientsForSteps = matchedIngredients.map((m, i) => ({
        name: draft.steps.length ? (draft.ingredients[i]?.name || m.ingredientName) : m.ingredientName,
        quantity: m.quantity ?? null,
        unit: draft.ingredients[i]?.unit ?? null,
      }));

      const payload = {
        title: draft.title,
        description: draft.description || undefined,
        difficulty: draft.difficulty || 'medium',
        servings: draft.servings || 4,
        prepTimeMin: draft.prepTimeMin || undefined,
        cookTimeMin: draft.cookTimeMin || undefined,
        restTimeMin: draft.restTimeMin || undefined,
        // Only when the recipe states a finished quantity AND its unit is one
        // the library knows; an unknown unit leaves the yield unset.
        ...(yieldUnitId && draft.yield ? { yieldAmount: draft.yield.amount, yieldUnitId } : {}),
        tags: draft.tags || [],
        // Only the structured-data path knows a cover image (schema.org
        // publishes one); the LLM path leaves it undefined.
        coverImageUrl: (draft as { imageUrl?: string }).imageUrl || undefined,
        sourceUrl: draft.sourceUrl || undefined,
        sources: draft.sourceUrl ? [{ type: 'url', label: t('import.originalRecipe'), url: draft.sourceUrl }] : [],
        isComponent: false,
        // The language the review step actually matched in: the parser's
        // detection when SmartChef has that language, otherwise whatever
        // the user picked in the selector above the review. Storing the
        // detected-but-unsupported code instead would file the recipe
        // under a language nothing else in the app can read.
        languageCode: matchLang || draft.language || contentLang || undefined,
        storageInstructions: draft.storageInstructions || undefined,
        tips: draft.tips || undefined,
        ingredients: matchedIngredients.map((ing, i) => ({
          sortOrder: i,
          ingredientId: ing.ingredientId,
          quantity: (typeof ing.quantity === 'number' && ing.quantity > 0) ? ing.quantity : undefined,
          quantityText: ing.quantityText || undefined,
          unitId: ing.unitId || undefined,
          notes: ing.notes || undefined,
          // Was hardcoded false, which made every imported ingredient
          // mandatory no matter what the source said — so a recipe with a
          // garnish "(facoltativo)" was hidden from the pantry over it.
          isOptional: ing.isOptional === true,
          groupName: ing.groupName || undefined,
          substituteFor: substituteRowOf(draft.ingredients, i),
        })),
        // Steps arrived with no link to the ingredients at all, so an
        // imported recipe opened in the editor showing every ingredient as
        // untouched at every step, and kitchen mode had no checklist to
        // show. The model is now asked which ingredients each step uses;
        // the names are resolved against the rows actually being saved
        // (never the model's array index), and the first literal mention in
        // the prose becomes an inline {{ing:N}} reference.
        steps: draft.steps.map((s) => {
          // What the model's lists say, plus what its quoted mentions prove: a
          // name the prose really contains counts as used even when the model
          // left it out of the step's list.
          const quoted = (kind: 'ingredient' | 'tool' | 'technique') => verifiedMentions(s.description, s.mentions, kind).map((m) => ({ name: m.name }));
          const modelUses = [...(s.ingredients ?? []), ...quoted('ingredient')];
          let stepIngredients = matchStepIngredients(modelUses, draftIngredientsForSteps);
          // A step with no list at all (structured-data pages never have one)
          // is read the old-fashioned way: each ingredient's own name in the prose.
          if (!(s.ingredients ?? []).length) {
            const taken = new Set(stepIngredients.map((r) => r.ingredientSortOrder));
            const named = ingredientsNamedInText(s.description, draftIngredientsForSteps, taken);
            stepIngredients = [...stepIngredients, ...named.map((i) => ({ ingredientSortOrder: i, amountMode: 'fraction' as const, portion: 1 }))];
          }
          const stepToolIds = [...new Set([...(s.tools ?? []), ...quoted('tool').map((m) => m.name)].map((n) => toolIdByName.get(normalizeName(n))).filter((id): id is string => !!id))];
          const stepTechIds = [...new Set([...(s.techniques ?? []), ...quoted('technique').map((m) => m.name)].map((n) => techniqueIdByName.get(normalizeName(n))).filter((id): id is string => !!id))];
          // The words the model quoted for a tool or technique are extra
          // wordings to look for, which is what lets an English-named entity
          // with no Italian synonym still be found in Italian prose.
          const withQuotes = (targets: typeof toolLinkTargets, kind: 'tool' | 'technique') => {
            const byName = new Map(verifiedMentions(s.description, s.mentions, kind).map((m) => [normalizeName(m.name), m.texts]));
            return targets.map((x) => ({ ...x, names: [...x.names, ...x.names.flatMap((n) => byName.get(normalizeName(n)) ?? [])] }));
          };
          let description = linkIngredientsInText(s.description, stepIngredients, draftIngredientsForSteps, ingredientMentionNames(s.description, s.mentions, draftIngredientsForSteps));
          description = linkEntitiesInText(description, 'tool', withQuotes(toolLinkTargets.filter((x) => stepToolIds.includes(x.id)), 'tool'));
          description = linkEntitiesInText(description, 'tech', withQuotes(techLinkTargets.filter((x) => stepTechIds.includes(x.id)), 'technique'));
          return {
            stepNumber: s.stepNumber,
            title: s.title || undefined,
            description,
            durationMin: s.durationMin || undefined,
            notes: s.notes || undefined,
            toolIds: stepToolIds,
            techniqueIds: stepTechIds,
            stepIngredients,
          };
        }),
        toolIds: matchedTools.map((t) => t.toolId),
        regions,
        regionCoords,
      };
      const res = await apiFetch('/api/recipes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(JSON.stringify(json.error || t('import.failedToCreateRecipe')));
      navigate(`/recipe/${json.data.id}?mode=edit`);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.failedToCreateRecipe'));
    } finally {
      setCreating(false);
    }
  };

  /** Reads the file just far enough to say which app it came from and how
   *  many recipes are in it. Silent on failure — an unrecognised file is
   *  simply not a migration, and the existing bundle importer still gets
   *  its turn when the button is pressed. */
  const detectMigration = async (file: File) => {
    setDetecting(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const result = await readMigrationFile(file.name, bytes);
      setMigration(result);
      if (result) {
        setPlanning(true);
        try {
          setBulkPlan(await planBulkImport(result.recipes));
        } finally {
          setPlanning(false);
        }
      }
    } catch (err) {
      console.warn('Migration detection failed:', err);
      setMigration(null);
    } finally {
      setDetecting(false);
    }
  };

  /** A PDF's own text layer first, OCR only when there isn't one.
   *
   *  That order matters: a printed recipe saved as a PDF reads exactly and
   *  instantly, while OCR is slow, needs a model download and is markedly
   *  less accurate. Either way the extracted text lands in the raw-text box
   *  rather than importing straight off — OCR output always wants a human
   *  eye before it becomes a recipe. */
  const handleScan = async () => {
    if (!scanFile) return;
    setScanning(true);
    setError(null);
    setScanStage(null);
    try {
      const isPdf = scanFile.type === 'application/pdf' || /\.pdf$/i.test(scanFile.name);
      let extracted = '';

      if (isPdf) {
        setScanStage(t('import.scanReadingPdf'));
        const pdf = await extractPdfText(new Uint8Array(await scanFile.arrayBuffer()));
        if (pdf.hasTextLayer) {
          extracted = pdf.text;
        } else {
          // A scanned cookbook page is a PDF full of images: there is
          // nothing to read, and saying so beats importing an empty recipe.
          throw new Error(t('import.scanPdfNoText'));
        }
      } else {
        // Every page, in the order they were chosen, joined with a blank
        // line — the raw-text parser reads the result as one document, so
        // an ingredient list on page one and steps on page two arrive as
        // one recipe rather than two imports to merge by hand.
        const pages: string[] = [];
        for (let i = 0; i < scanFiles.length; i++) {
          const onProgress = (p: OcrProgress) => {
            const pct = p.ratio === null ? '' : ` ${Math.round(p.ratio * 100)}%`;
            const of = scanFiles.length > 1 ? ` (${i + 1}/${scanFiles.length})` : '';
            setScanStage((p.stage === 'loading' ? t('import.scanLoadingModel') : t('import.scanReading')) + of + pct);
          };
          pages.push(await readImageText(scanFiles[i], ocrLanguageFor(contentLang), onProgress));
        }
        extracted = pages.filter((p) => p.trim()).join(PAGE_SEPARATOR);
      }

      if (!extracted.trim()) throw new Error(t('import.scanNothingFound'));

      // Hand it to the raw-text tab, which already knows how to turn prose
      // into a recipe (template parse first, then the model).
      setSourceType('text');
      setInputVal(extracted);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
    } finally {
      setScanning(false);
      setScanStage(null);
    }
  };

  /** Hands the whole file to the configured provider instead of reducing it
   *  to text first.
   *
   *  This is the path OCR cannot cover: a voice note, a clip, a
   *  handwritten card, a photo whose two-column layout OCR flattens into
   *  interleaved nonsense. It goes straight into the same Review Matches
   *  step as every other import — beginReview() does not care which
   *  producer it came from, which is the whole reason parsing and matching
   *  are separate. */
  const handleAnalyseMedia = async () => {
    if (!scanFile) return;
    // Checked here, not only in the parser: encoding a 15 MB clip to base64
    // and pushing it up a domestic connection takes long enough that
    // learning afterwards the provider was never going to read it is a
    // genuinely bad experience. Both runtimes still enforce it server-side
    // — this is the version that saves the upload.
    if (!multiPageValid) {
      setError(t('import.scanMultiImageOnly'));
      return;
    }
    const preflight = checkMediaForProvider(
      mimeTypeOf(scanFile),
      scanFiles.reduce((sum, f) => sum + f.size, 0),
      llmProvider,
    );
    if (!preflight.ok) {
      setError(preflight.reason ?? t('import.importFailed'));
      return;
    }
    setAnalysing(true);
    setParsing(true);
    setError(null);
    resetDraft();
    try {
      const media = await Promise.all(
        scanFiles.map(async (file) => ({
          mimeType: mimeTypeOf(file),
          data: await fileToBase64(file),
          fileName: file.name,
        })),
      );
      const res = await apiFetch('/api/recipes/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '', inputType: 'media', media, lang: contentLang || undefined }),
        // Same ceiling as the text path: a local vision model on CPU is
        // slower reading an image than it is reading prose, not faster.
        timeoutMs: 650_000,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('import.importFailed'));
      await beginReview(json.data as TemplateParseResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
    } finally {
      setAnalysing(false);
      setParsing(false);
    }
  };

  const handleBulkImport = async () => {
    if (!bulkPlan) return;
    setImportingFile(true);
    setError(null);
    setBulkSummary(null);
    try {
      const categoryId = await loadCategoriesOnce().then((cats) => cats?.[0]?.id);
      if (!categoryId) throw new Error(t('import.noCategory'));
      const unitsRes = await apiFetch('/api/units');
      const units = (await unitsRes.json()).data || [];
      const summary = await runBulkImport(bulkPlan, categoryId, units, setBulkProgress);
      setBulkSummary(summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
    } finally {
      setImportingFile(false);
      setBulkProgress(null);
    }
  };

  const handleImportFile = async () => {
    if (!selectedFile) return;
    setImportingFile(true);
    setError(null);
    setFileResult(null);
    try {
      const text = await selectedFile.text();
      let bundle: unknown;
      try {
        bundle = JSON.parse(text);
      } catch {
        throw new Error(t('import.notValidJson'));
      }
      const res = await apiFetch('/api/share/recipes/import-bundle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle),
        timeoutMs: 120_000,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ? JSON.stringify(json.error) : t('import.importFailed'));
      setFileResult(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('import.importFailed'));
    } finally {
      setImportingFile(false);
    }
  };

  const removeButton = (onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      title={t('common.delete')}
      aria-label={t('common.delete')}
      className="shrink-0 -mt-1 -mr-1 p-1 rounded-lg text-zinc-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
    >
      <span className="material-symbols-outlined text-lg">delete</span>
    </button>
  );

  const renderResolutionRow = (
    kind: 'ingredient' | 'tool' | 'technique',
    index: number,
    name: string,
    sugs: MatchSuggestion[],
    resolution: Resolution | undefined,
    setResolution: (r: Resolution) => void,
    onRemove?: () => void,
    extra?: React.ReactNode
  ) => {
    const isSearching = searchQuery?.kind === kind && searchQuery.index === index;
    const suggestion = kind === 'ingredient' ? naming[index] : undefined;
    const suggestedName = suggestion?.name ?? name;
    const newName = newRowName(resolution, suggestedName);
    const namingBusy = kind === 'ingredient' && namingPending.has(index);
    // The English catalog name stays the one created, but the user's own
    // language is shown beside it so the row is recognizable at a glance.
    // Only while the name is the AI's (an edited name is translated on create).
    const preferredTranslation = contentLang && contentLang !== 'en' && suggestion && newName === suggestion.name
      ? suggestion.translations.find((tr) => tr.lang === contentLang)?.text?.trim() || null
      : null;
    return (
      <div key={`${kind}-${index}`} className="rounded-2xl border border-zinc-100 dark:border-zinc-800 p-4 bg-zinc-50/50 dark:bg-zinc-900/50">
        <div className="flex items-start justify-between gap-2 mb-2">
          <p className="text-sm font-bold text-zinc-800 dark:text-zinc-200 min-w-0 break-words">{name}</p>
          {onRemove && removeButton(onRemove)}
        </div>
        <div className="space-y-1.5">
          {sugs.map((s) => (
            <label key={s.id} className="flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="radio"
                checked={resolution?.choice === 'existing' && resolution.id === s.id}
                onChange={() => setResolution({ choice: 'existing', id: s.id, name: s.name })}
              />
              <span className="text-zinc-700 dark:text-zinc-300">{s.name}</span>
              <span className="text-zinc-400 dark:text-zinc-500">({Math.round(s.score * 100)}%)</span>
              {/* A row the AI named as the library match, which string
                  similarity would not have found on its own — "planetaria"
                  for an existing "Stand Mixer". Worth flagging precisely
                  because it is pre-selected: the same mechanism that saves
                  a click on a right answer would otherwise fold a genuinely
                  different ingredient into an existing row unseen. */}
              {s.viaCatalog && (
                <span className="text-[10px] font-bold uppercase tracking-wide text-primary bg-primary/10 rounded px-1.5 py-0.5">
                  {t('import.aiSuggestedMatch')}
                </span>
              )}
            </label>
          ))}
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="radio"
              checked={resolution?.choice === 'new'}
              onChange={() => {
                setResolution({ choice: 'new' });
                if (kind === 'ingredient') {
                  loadCategoriesOnce();
                  if (draft) void requestNaming(draft, [index]);
                }
              }}
            />
            <span className="text-amber-700 font-bold">{t('import.createNew', { name: preferredTranslation ? `${newName} (${preferredTranslation})` : newName })}</span>
          </label>
          {resolution?.choice === 'new' && (
            <div className="mt-1 space-y-1">
              <label className="block text-[10px] font-bold uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
                {kind === 'ingredient' ? t('import.newNameEnglish') : t('import.newName')}
                <input
                  type="text"
                  value={resolution.name ?? suggestedName}
                  onChange={(e) => setResolution({ ...resolution, name: e.target.value })}
                  placeholder={suggestedName}
                  className="mt-1 block w-full text-xs font-normal normal-case tracking-normal text-zinc-800 dark:text-zinc-200 bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-700 px-2 py-1.5"
                />
              </label>
              {kind === 'ingredient' && !namingBusy && !suggestion && namingError[index] && (
                <p className="text-[11px] text-red-600 dark:text-red-400">
                  {t('import.namingFailed', { reason: namingError[index] })}{' '}
                  <button type="button" className="font-bold underline" onClick={() => draft && void requestNaming(draft, [index], true)}>
                    {t('import.namingRetry')}
                  </button>
                </p>
              )}
              {namingBusy && (
                <p className="text-[11px] text-zinc-400 dark:text-zinc-500">{t('import.namingBusy')}</p>
              )}
              {suggestion && newName === suggestion.name && (suggestion.parent || suggestion.translations.some((tr) => tr.lang !== 'en')) && (
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
                  {suggestion.parent && <>{t('import.varietyOf', { name: suggestion.parent })}{' · '}</>}
                  {suggestion.translations.filter((tr) => tr.lang !== 'en').map((tr) => `${tr.lang.toUpperCase()} ${tr.text}`).join(' · ')}
                </p>
              )}
              {suggestion && newName !== suggestion.name && (
                <p className="text-[11px] text-zinc-400 dark:text-zinc-500">{t('import.translatedOnCreate')}</p>
              )}
            </div>
          )}
          {resolution?.choice === 'new' && kind === 'ingredient' && (
            <select
              value={resolution.categoryId || ''}
              onChange={(e) => setResolution({ ...resolution, categoryId: e.target.value })}
              className="mt-1 w-full text-xs bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-700 px-2 py-1.5"
            >
              <option value="">{t('import.pickCategory')}</option>
              {(categories || []).map((c) => (
                <option key={c.id} value={c.id}>{c.translated_name || c.name}</option>
              ))}
            </select>
          )}
        </div>
        {!isSearching ? (
          <button
            type="button"
            onClick={() => setSearchQuery({ kind, index, query: '' })}
            className="mt-2 text-[11px] font-bold text-primary hover:underline"
          >
            {t('import.searchExisting')}
          </button>
        ) : (
          <CatalogSearchBox
            query={searchQuery.query}
            onQueryChange={(query) => setSearchQuery({ kind, index, query })}
            search={(q) => runSearch(kind, q)}
            selectedId={resolution?.choice === 'existing' ? resolution.id : undefined}
            onClose={() => setSearchQuery(null)}
            onPick={(result) => {
              setResolution({ choice: 'existing', id: result.id, name: result.name });
              // Merge the pick into this row's suggestion list so its radio
              // is there (and stays selected) once the search box closes.
              if (suggestions) {
                const key = kind === 'ingredient' ? 'ingredients' : kind === 'tool' ? 'tools' : 'techniques';
                const existing = suggestions[key][name] ?? [];
                if (!existing.some((sug) => sug.id === result.id)) {
                  setSuggestions({ ...suggestions, [key]: { ...suggestions[key], [name]: [result, ...existing] } });
                }
              }
            }}
          />
        )}
        {extra}
      </div>
    );
  };

  return (
    <AppLayout>
      <div className="p-4 sm:p-12 max-w-6xl mx-auto">
          <div className="mb-8 sm:mb-12">
            <h1 className="text-4xl sm:text-6xl font-black text-zinc-900 dark:text-zinc-100 tracking-tighter mb-4">{t('import.title')}</h1>
            <p className="text-zinc-500 dark:text-zinc-400 text-lg max-w-xl leading-relaxed">
              {t('import.subtitle')}
            </p>
          </div>

          {/* min-w-0 on each column is what keeps a phone from scrolling
              sideways: a grid item's default min-width is its content's, so
              the row of four source buttons used to stretch the whole card past the
              screen edge. */}
          <div className="grid grid-cols-12 gap-6 lg:gap-10">
            {/* Input Form */}
            <div className="col-span-12 lg:col-span-7 min-w-0">
              <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] shadow-sm border border-zinc-100 dark:border-zinc-800 overflow-hidden">
                <div className="p-5 sm:p-8 border-b border-zinc-50 dark:border-zinc-800 flex flex-col sm:flex-row gap-4 sm:justify-between items-start sm:items-center">
                   <h3 className="text-[10px] font-black text-primary tracking-[0.2em] uppercase">{t('import.sourceMaterial')}</h3>
                   <div className="grid grid-cols-4 w-full sm:w-auto sm:flex bg-zinc-100 dark:bg-zinc-800 p-1 rounded-xl">
                      <button
                        onClick={() => setSourceType('url')}
                        className={`px-2 sm:px-4 py-1.5 rounded-lg text-[10px] leading-tight font-black transition-all ${sourceType === 'url' ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-400 dark:text-zinc-500'}`}
                      >{t('import.url')}</button>
                      <button
                         onClick={() => setSourceType('text')}
                         className={`px-2 sm:px-4 py-1.5 rounded-lg text-[10px] leading-tight font-black transition-all ${sourceType === 'text' ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-400 dark:text-zinc-500'}`}
                      >{t('import.rawText')}</button>
                      <button
                         onClick={() => setSourceType('file')}
                         className={`px-2 sm:px-4 py-1.5 rounded-lg text-[10px] leading-tight font-black transition-all ${sourceType === 'file' ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-400 dark:text-zinc-500'}`}
                      >{t('import.importFileTab')}</button>
                      <button
                         onClick={() => setSourceType('scan')}
                         className={`px-2 sm:px-4 py-1.5 rounded-lg text-[10px] leading-tight font-black transition-all ${sourceType === 'scan' ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-400 dark:text-zinc-500'}`}
                      >{t('import.scanTab')}</button>
                   </div>
                </div>
                <div className="p-5 sm:p-10">
                  {sourceType === 'scan' ? (
                    <>
                      <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mb-4">
                        {t('import.scanHint')}
                      </p>
                      <label className="flex flex-col items-center justify-center gap-3 w-full h-48 bg-zinc-50/50 dark:bg-zinc-900/50 rounded-3xl border-2 border-dashed border-zinc-200 dark:border-zinc-700 cursor-pointer hover:border-primary/40 transition-colors">
                        <span className="material-symbols-outlined text-3xl text-zinc-300 dark:text-zinc-600">document_scanner</span>
                        <span className="text-sm font-bold text-zinc-500 dark:text-zinc-400 px-4 text-center">
                          {scanFiles.length > 1
                            ? t('import.scanPagesChosen', { count: scanFiles.length })
                            : scanFile
                              ? scanFile.name
                              : t('import.chooseScan')}
                        </span>
                        <input
                          type="file"
                          multiple
                          accept="image/*,application/pdf,.pdf,audio/*,video/*"
                          className="hidden"
                          onChange={(e) => { setScanFiles(Array.from(e.target.files ?? [])); setError(null); }}
                        />
                      </label>

                      <p className="sc-hint mt-3">
                        {t('import.scanOcrCaveat', { mb: OCR_MODEL_MB })}
                      </p>

                      {/* Two genuinely different routes, and which one
                          LEADS depends on the file rather than being fixed.
                          The AI route reads handwriting, a two-column
                          layout and a photo taken at an angle, and it
                          produces a finished recipe in one step; OCR gives
                          back a wall of text to correct by hand, and cannot
                          hear a voice note at all. So when the configured
                          provider can read what was chosen, the AI route is
                          the primary button.

                          OCR still leads — and is still the better answer —
                          when no provider is configured, when the provider
                          cannot read this kind of file, or when someone
                          wants it done offline and for free. */}
                      {(() => {
                        const PRIMARY =
                          'mt-8 w-full py-5 bg-primary text-white rounded-3xl font-black text-lg shadow-xl shadow-primary/20 flex items-center justify-center gap-3 hover:scale-[1.01] active:scale-[0.99] transition-all disabled:opacity-50 disabled:scale-100';
                        const SECONDARY =
                          'mt-3 w-full py-4 rounded-3xl font-black border-2 border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 flex items-center justify-center gap-3 hover:border-primary/40 hover:text-primary transition-all disabled:opacity-50';
                        const ocrButton = (primary: boolean) => (
                          <button
                            key="ocr"
                            onClick={handleScan}
                            disabled={scanning || analysing || !scanFile || !scanIsReadable}
                            title={scanFile && !scanIsReadable ? t('import.scanOcrOnlyForText') : undefined}
                            className={primary ? PRIMARY : SECONDARY}
                          >
                            <span className={`material-symbols-outlined ${scanning ? 'animate-spin' : ''}`}>
                              {scanning ? 'settings' : 'document_scanner'}
                            </span>
                            {scanStage ?? (scanning ? t('import.scanning') : t('import.scanStart'))}
                          </button>
                        );
                        const aiButton = (primary: boolean) => (
                          <button
                            key="ai"
                            onClick={handleAnalyseMedia}
                            disabled={scanning || analysing || !scanFile || !multiPageValid}
                            className={primary ? PRIMARY : SECONDARY}
                          >
                            <span className={`material-symbols-outlined ${analysing ? 'animate-spin' : ''}`}>
                              {analysing ? 'settings' : 'auto_awesome'}
                            </span>
                            {analysing ? t('import.scanAiRunning') : t('import.scanAiStart')}
                          </button>
                        );
                        return aiLeads
                          ? [aiButton(true), ocrButton(false)]
                          : [ocrButton(true), aiButton(false)];
                      })()}

                      {/* Says WHICH route is about to run and why. The 12 MB
                          model download OCR triggers used to arrive with no
                          explanation at all. */}
                      <p className="sc-hint mt-3">
                        {aiLeads ? t('import.scanAiHint') : t('import.scanOcrLeadHint')}
                      </p>
                      {scanFiles.length > 1 && (
                        <p className="sc-hint mt-1">
                          {multiPageValid ? t('import.scanPagesHint') : t('import.scanMultiImageOnly')}
                        </p>
                      )}
                      {scanFile && !scanIsReadable && (
                        <p className="sc-hint mt-1">{t('import.scanOcrOnlyForText')}</p>
                      )}
                      {/* Said as soon as the file is chosen rather than
                          only on press: the answer does not depend on
                          anything that happens in between, and knowing now
                          is what lets someone switch provider before
                          waiting through an upload. */}
                      {mediaCheck && !mediaCheck.ok && (
                        <p className="mt-2 text-[11px] font-bold text-amber-700 dark:text-amber-500">{mediaCheck.reason}</p>
                      )}
                    </>
                  ) : sourceType === 'file' ? (
                    <>
                      <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mb-4">
                        {t('import.fileHintPrefix')} <code className="bg-zinc-100 dark:bg-zinc-800 rounded px-1.5 py-0.5">.smartchef.json</code> {t('import.fileHintSuffix')}
                      </p>
                      <label className="flex flex-col items-center justify-center gap-3 w-full h-48 bg-zinc-50/50 dark:bg-zinc-900/50 rounded-3xl border-2 border-dashed border-zinc-200 dark:border-zinc-700 cursor-pointer hover:border-primary/40 transition-colors">
                        <span className="material-symbols-outlined text-3xl text-zinc-300 dark:text-zinc-600">upload_file</span>
                        <span className="text-sm font-bold text-zinc-500 dark:text-zinc-400">
                          {selectedFile ? selectedFile.name : t('import.chooseFile')}
                        </span>
                        <input
                          type="file"
                          accept=".json,.paprikarecipes,.paprikarecipe,.melarecipes,.crumb,.zip,.html,application/json"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0] ?? null;
                            setSelectedFile(file);
                            setFileResult(null);
                            setError(null);
                            setMigration(null);
                            setBulkPlan(null);
                            setBulkSummary(null);
                            if (file) void detectMigration(file);
                          }}
                        />
                      </label>
                      {/* ── Migration from another app ───────────────── */}
                      {detecting && (
                        <p className="mt-6 text-sm text-zinc-400 dark:text-zinc-500 font-medium">{t('import.detecting')}</p>
                      )}

                      {migration && bulkPlan && !bulkSummary && (
                        <div className="mt-6 sc-panel p-5 space-y-4">
                          <div className="flex items-start gap-3">
                            <span className="material-symbols-outlined text-primary">move_down</span>
                            <div className="min-w-0">
                              <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                                {t('import.migrationDetected', {
                                  app: MIGRATION_SOURCE_LABELS[migration.source],
                                  count: migration.recipes.length,
                                })}
                              </p>
                              <p className="sc-hint mt-1">
                                {t('import.migrationMatched', {
                                  matched: bulkPlan.ingredients.filter((d) => d.matchedId).length,
                                  total: bulkPlan.uniqueIngredientCount,
                                })}
                              </p>
                              {migration.skipped.length > 0 && (
                                <p className="sc-hint mt-1">
                                  {t('import.migrationSkipped', { count: migration.skipped.length })}
                                </p>
                              )}
                            </div>
                          </div>

                          {/* Only names the matcher was unsure about: a
                              confident match needs no decision, and a name
                              with no candidates at all is unambiguously new. */}
                          {bulkPlan.needsReview.length > 0 && (
                            <details className="rounded-xl bg-white dark:bg-zinc-900 p-3">
                              <summary className="cursor-pointer text-xs font-bold text-zinc-600 dark:text-zinc-300">
                                {t('import.migrationReview', { count: bulkPlan.needsReview.length })}
                              </summary>
                              <div className="mt-3 space-y-2 max-h-56 overflow-y-auto">
                                {bulkPlan.needsReview.map((d) => (
                                  <div key={d.name} className="flex items-center gap-2 text-xs">
                                    <span className="flex-1 min-w-0 truncate font-bold text-zinc-700 dark:text-zinc-300">{d.name}</span>
                                    <select
                                      value={d.matchedId ?? ''}
                                      onChange={(e) => {
                                        const id = e.target.value || null;
                                        const match = d.suggestions.find((sg) => sg.id === id);
                                        setBulkPlan({
                                          ...bulkPlan,
                                          ingredients: bulkPlan.ingredients.map((x) =>
                                            x.name === d.name ? { ...x, matchedId: id, matchedName: match?.name } : x,
                                          ),
                                          needsReview: bulkPlan.needsReview.map((x) =>
                                            x.name === d.name ? { ...x, matchedId: id, matchedName: match?.name } : x,
                                          ),
                                        });
                                      }}
                                      className="sc-field-inset w-48 shrink-0 text-xs"
                                    >
                                      <option value="">{t('import.migrationCreateNew')}</option>
                                      {d.suggestions.slice(0, 5).map((sg) => (
                                        <option key={sg.id} value={sg.id}>
                                          {sg.name} ({Math.round(sg.score * 100)}%)
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}

                          <button
                            onClick={handleBulkImport}
                            disabled={importingFile || planning}
                            className="w-full py-4 bg-primary text-white rounded-2xl font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50"
                          >
                            {bulkProgress
                              ? t('import.migrationProgress', { done: bulkProgress.done, total: bulkProgress.total })
                              : t('import.migrationImport', { count: migration.recipes.length })}
                          </button>
                          {bulkProgress && (
                            <div className="h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-700 overflow-hidden">
                              <div
                                className="h-full bg-primary transition-all duration-200"
                                style={{ width: `${bulkProgress.total ? (bulkProgress.done / bulkProgress.total) * 100 : 0}%` }}
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {bulkSummary && (
                        <div className="mt-6 sc-panel p-5 space-y-3">
                          <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                            {t('import.migrationDone', { created: bulkSummary.created, ingredients: bulkSummary.newIngredients })}
                          </p>
                          {bulkSummary.failed.length > 0 && (
                            <details>
                              <summary className="cursor-pointer text-xs font-bold text-amber-600 dark:text-amber-500">
                                {t('import.migrationFailed', { count: bulkSummary.failed.length })}
                              </summary>
                              <ul className="mt-2 space-y-1 max-h-40 overflow-y-auto">
                                {bulkSummary.failed.map((f, i) => (
                                  <li key={i} className="sc-hint">{f.title} - {f.reason}</li>
                                ))}
                              </ul>
                            </details>
                          )}
                          <button
                            onClick={() => navigate('/')}
                            className="w-full py-3 bg-primary text-white rounded-2xl font-black hover:bg-primary/90 transition-all"
                          >
                            {t('import.goToGallery')}
                          </button>
                        </div>
                      )}

                      <button
                        onClick={handleImportFile}
                        disabled={importingFile || !selectedFile || !!migration}
                        className="mt-8 w-full py-5 bg-gradient-to-r from-primary to-primary-container text-white rounded-3xl font-black text-lg shadow-xl shadow-primary/20 flex items-center justify-center gap-3 hover:scale-[1.01] active:scale-[0.99] transition-all disabled:opacity-50 disabled:scale-100"
                      >
                        <span className={`material-symbols-outlined ${importingFile ? 'animate-spin' : ''}`}>
                          {importingFile ? 'sync' : 'file_upload'}
                        </span>
                        {importingFile ? t('import.importing') : t('import.importFileTab')}
                      </button>
                      {error && (
                        <div className="mt-4 px-5 py-4 bg-red-50 border border-red-100 rounded-2xl text-sm text-red-600 font-medium">
                          {error}
                        </div>
                      )}
                      {fileResult && (
                        <div className="mt-8 bg-white dark:bg-zinc-900 rounded-3xl border border-zinc-100 dark:border-zinc-800 p-8">
                          <div className="flex items-center gap-2 mb-4 text-primary">
                            <span className="material-symbols-outlined">check_circle</span>
                            <p className="font-black">
                              {t('import.recipesImported', { count: fileResult.recipeIds.length })}
                            </p>
                          </div>
                          {fileResult.matchedIngredients.length > 0 && (
                            <>
                              <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">
                                {t('import.ingredientsCount', { count: fileResult.matchedIngredients.length })}
                              </p>
                              <div className="flex flex-wrap gap-2 mb-4">
                                {fileResult.matchedIngredients.map((ing, i) => (
                                  <span
                                    key={i}
                                    title={ing.isNew ? t('import.newIngredientCreated') : t('import.matchedPercent', { percent: Math.round(ing.confidence * 100) })}
                                    className={`px-3 py-1 rounded-lg text-[10px] font-bold uppercase flex items-center gap-1 ${ing.isNew ? 'bg-amber-50 text-amber-700' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400'}`}
                                  >
                                    {ing.isNew && <span className="material-symbols-outlined text-[12px]">fiber_new</span>}
                                    {ing.ingredientName}
                                  </span>
                                ))}
                              </div>
                            </>
                          )}
                          {fileResult.matchedTools.length > 0 && (
                            <>
                              <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">
                                {t('import.toolsCount', { count: fileResult.matchedTools.length })}
                              </p>
                              <div className="flex flex-wrap gap-2 mb-4">
                                {fileResult.matchedTools.map((tool, i) => (
                                  <span
                                    key={i}
                                    title={tool.isNew ? t('import.newToolCreated') : t('import.matchedToExistingTool')}
                                    className={`px-3 py-1 rounded-lg text-[10px] font-bold uppercase flex items-center gap-1 ${tool.isNew ? 'bg-amber-50 text-amber-700' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400'}`}
                                  >
                                    {tool.isNew && <span className="material-symbols-outlined text-[12px]">fiber_new</span>}
                                    {tool.toolName}
                                  </span>
                                ))}
                              </div>
                            </>
                          )}
                          {fileResult.warnings.length > 0 && (
                            <div className="mb-4 space-y-1.5">
                              {fileResult.warnings.map((w, i) => (
                                <p key={i} className="text-[11px] text-zinc-400 dark:text-zinc-500 leading-snug">{w}</p>
                              ))}
                            </div>
                          )}
                          <button
                            onClick={() => navigate(fileResult.recipeIds.length === 1 ? `/recipe/${fileResult.recipeIds[0]}?mode=edit` : '/')}
                            className="w-full py-4 bg-primary text-white rounded-2xl font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98]"
                          >
                            {fileResult.recipeIds.length === 1 ? t('import.reviewRecipe') : t('import.goToGallery')}
                          </button>
                        </div>
                      )}
                    </>
                  ) : sourceType === 'url' ? (
                    <input
                      type="url"
                      value={inputVal}
                      onChange={(e) => setInputVal(e.target.value)}
                      placeholder={t('import.urlPlaceholder')}
                      className="w-full bg-zinc-50/50 dark:bg-zinc-900/50 rounded-2xl border-none focus:ring-2 focus:ring-primary/10 text-zinc-700 dark:text-zinc-300 font-medium p-6"
                    />
                  ) : (
                    <>
                      {/* Stacked, not side-by-side: this card is ~700px at
                          its widest and the toolbar eats ~370px of it, which
                          left the explanation wrapping in a 300px ribbon. */}
                      <div className="flex flex-col gap-3 mb-3">
                        <div className="min-w-0">
                          <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium">
                            {t('import.notSureFormat')}
                          </p>
                          {templateFormat === 'json' && (
                            <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-1">
                              {t('import.jsonTemplateHint')}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <div className="flex bg-zinc-100 dark:bg-zinc-800 rounded-lg p-0.5">
                            {(['text', 'json'] as const).map((fmt) => (
                              <button
                                key={fmt}
                                type="button"
                                onClick={() => setTemplateFormat(fmt)}
                                className={`px-3 py-1 rounded-md text-[11px] font-bold transition-colors ${
                                  templateFormat === fmt
                                    ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm'
                                    : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-300'
                                }`}
                              >
                                {fmt === 'json' ? t('import.templateFormatJson') : t('import.templateFormatText')}
                              </button>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={copyTemplate}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 text-[11px] font-bold hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors whitespace-nowrap"
                          >
                            <span className="material-symbols-outlined text-[14px]">{templateCopied ? 'check' : 'content_copy'}</span>
                            {templateCopied ? t('import.copied') : t('import.copyTemplate')}
                          </button>
                          <button
                            type="button"
                            onClick={useTemplate}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-[11px] font-bold hover:bg-zinc-800 transition-colors whitespace-nowrap"
                          >
                            <span className="material-symbols-outlined text-[14px]">description</span>
                            {t('import.useTemplate')}
                          </button>
                        </div>
                      </div>
                      <textarea
                        value={inputVal}
                        onChange={(e) => setInputVal(e.target.value)}
                        placeholder={t('import.rawTextPlaceholder')}
                        ref={rawTextRef}
                        spellCheck={false}
                        className="w-full min-h-[20rem] max-h-[65vh] overflow-y-auto bg-zinc-50/50 dark:bg-zinc-900/50 rounded-3xl border-none focus:ring-2 focus:ring-primary/10 text-zinc-700 dark:text-zinc-300 font-medium leading-relaxed resize-y p-6"
                      />
                    </>
                  )}
                  {sourceType !== 'file' && (
                    <>
                      {parsesLocally && (
                        <p className="mt-6 flex items-center justify-center gap-1.5 text-xs font-bold text-primary">
                          <span className="material-symbols-outlined text-[16px]">bolt</span>
                          {t('import.noAiNeeded')}
                        </p>
                      )}
                      <button
                        onClick={handleStartImport}
                        disabled={parsing || matching || fetchingPage || !inputVal}
                        className={`w-full py-5 rounded-3xl font-black text-lg text-white shadow-xl shadow-primary/20 flex items-center justify-center gap-3 hover:scale-[1.01] active:scale-[0.99] transition-all disabled:opacity-50 disabled:scale-100 ${
                          parsesLocally ? 'mt-3 bg-primary' : 'mt-8 bg-gradient-to-r from-primary to-primary-container'
                        }`}
                      >
                        <span className={`material-symbols-outlined ${parsing || fetchingPage ? 'animate-spin' : ''}`}>
                          {parsing || fetchingPage ? 'settings' : parsesLocally ? 'bolt' : 'auto_fix_high'}
                        </span>
                        {fetchingPage
                          ? t('import.readingPage')
                          : parsing
                            ? t('import.analyzingRecipe')
                            : parsesLocally
                              ? t('import.importRecipe')
                              : t('import.startAiTransformation')}
                      </button>
                      {error && (
                        <div className="mt-4 px-5 py-4 bg-red-50 border border-red-100 rounded-2xl text-sm text-red-600 font-medium">
                          {error}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Sidebar: placeholder / parsing / Review Matches */}
            <div className="col-span-12 lg:col-span-5 min-w-0 space-y-6 sm:space-y-8">
               {!draft && !parsing && !matching && (
                 <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-8 shadow-sm border border-zinc-100 dark:border-zinc-800 text-center">
                    <span className="material-symbols-outlined text-4xl text-zinc-300 dark:text-zinc-600 mb-3">auto_fix_high</span>
                    <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium">{t('import.pasteToPreview')}</p>
                 </div>
               )}

               {parsing && (
                 <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-8 shadow-sm border border-zinc-100 dark:border-zinc-800 relative overflow-hidden group">
                    <div className="relative z-10 flex flex-col items-center text-center">
                       <div className="w-16 h-16 rounded-full bg-white dark:bg-zinc-900 shadow-xl flex items-center justify-center mb-6 relative">
                          <span className="material-symbols-outlined text-primary text-3xl animate-pulse">model_training</span>
                          <div className="absolute inset-0 rounded-full border-2 border-primary/20 animate-ping"></div>
                       </div>
                       <h3 className="text-2xl font-black text-zinc-900 dark:text-zinc-100 mb-2">{t('import.culinaryAiActive')}</h3>
                       <p className="text-primary font-bold text-xs tracking-tight">{parseStatusText}</p>
                       <div className="w-full h-1.5 bg-zinc-100 dark:bg-zinc-800 rounded-full mt-5 overflow-hidden">
                         <div
                           className="h-full bg-gradient-to-r from-primary to-primary-container rounded-full transition-all duration-500 ease-out"
                           style={{ width: `${parseProgressPct}%` }}
                         />
                       </div>
                       <p className="text-zinc-400 dark:text-zinc-500 text-[11px] mt-3 font-bold tabular-nums">{t('import.elapsed', { time: formatElapsed(elapsedMs) })}</p>
                       {runsLocalModel && (
                         <p className="text-zinc-400 dark:text-zinc-500 text-[11px] mt-2">{t('import.localModelNote')}</p>
                       )}
                    </div>
                 </div>
               )}

               {matching && (
                 <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-8 shadow-sm border border-zinc-100 dark:border-zinc-800 text-center">
                    <span className="material-symbols-outlined text-3xl text-primary animate-spin mb-3">sync</span>
                    <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium">{t('import.findingMatches')}</p>
                 </div>
               )}

               {draft && !matching && (
                 <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] overflow-hidden shadow-xl shadow-zinc-200/50 border border-zinc-100 dark:border-zinc-800">
                    <div className="p-8 max-h-[80vh] overflow-y-auto">
                       <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-1">{t('import.reviewMatches')}</p>
                       <h4 className="text-2xl font-black text-zinc-900 dark:text-zinc-100 leading-tight mb-4">{draft.title || t('import.untitledRecipe')}</h4>

                       {/* The language every suggestion below was scored in.
                           Shown rather than assumed: a wrong guess here is
                           what turns the whole list into nonsense ("sale"
                           → "Sage"), and it is one dropdown to put right
                           versus twenty rows to correct by hand. */}
                       <div className="mb-6 rounded-2xl border border-zinc-100 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-800/40 px-4 py-3">
                         <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                           <span className="text-[10px] font-black uppercase tracking-widest text-zinc-500 dark:text-zinc-400">
                             {t('import.matchLanguage')}
                           </span>
                           <select
                             value={matchLang}
                             onChange={(e) => void changeMatchLang(e.target.value)}
                             disabled={rematching}
                             className="sc-field-inset w-auto min-w-[9rem] cursor-pointer text-xs disabled:opacity-50"
                           >
                             {languages.map((l) => (
                               <option key={l.code} value={l.code}>{l.label}</option>
                             ))}
                           </select>
                           {rematching && <span className="text-[11px] font-bold text-primary">{t('import.rematching')}</span>}
                         </div>
                         <p className="sc-hint mt-2">
                           {detectedUnsupportedLang
                             ? t('import.langUnsupported', { lang: detectedUnsupportedLang.toUpperCase() })
                             : t('import.matchLanguageHint')}
                         </p>
                       </div>

                       {/* The recipe's overall times, shown before saving:
                           when the source states none they are the sum of
                           the step durations (lib/recipeTimes.ts), which is
                           worth a glance and one correction here rather
                           than four empty tiles on the saved recipe. */}
                       <div className="mb-6">
                         <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-3">{t('import.times')}</p>
                         <div className="grid grid-cols-3 gap-3">
                           {([
                             ['prepTimeMin', 'recipeDetail.prepTime'],
                             ['restTimeMin', 'recipeDetail.waitingTime'],
                             ['cookTimeMin', 'recipeDetail.cookTime'],
                           ] as const).map(([field, labelKey]) => (
                             <label key={field} className="block min-w-0">
                               <span className="block text-[10px] uppercase font-bold text-zinc-400 dark:text-zinc-500 mb-1 truncate">{t(labelKey)}</span>
                               <input
                                 type="number"
                                 min={0}
                                 inputMode="numeric"
                                 value={draft[field] || ''}
                                 onChange={(e) => {
                                   const minutes = parseInt(e.target.value, 10);
                                   setDraft({ ...draft, [field]: Number.isFinite(minutes) && minutes > 0 ? minutes : undefined });
                                 }}
                                 placeholder="—"
                                 className="sc-field-inset w-full"
                               />
                             </label>
                           ))}
                         </div>
                         <p className="sc-hint mt-2">
                           {t('import.timesHint', {
                             total: formatDurationWith(t, (draft.prepTimeMin || 0) + (draft.restTimeMin || 0) + (draft.cookTimeMin || 0)),
                           })}
                         </p>
                       </div>

                       {draft.ingredients.length > 0 && (
                         <>
                           <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-3">{t('import.ingredientsCount', { count: draft.ingredients.length })}</p>
                           <div className="space-y-3 mb-6">
                             {draft.ingredients.map((ing, i) =>
                               renderResolutionRow(
                                 'ingredient', i, ing.name,
                                 suggestions?.ingredients[ing.name] || [],
                                 ingredientRes[i],
                                 (r) => setIngredientRes((prev) => prev.map((p, idx) => (idx === i ? r : p))),
                                 () => removeIngredient(i)
                               )
                             )}
                           </div>
                         </>
                       )}

                       {draft.tools.length > 0 && (
                         <>
                           <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-3">{t('import.toolsCount', { count: draft.tools.length })}</p>
                           <div className="space-y-3 mb-6">
                             {draft.tools.map((name, i) =>
                               renderResolutionRow(
                                 'tool', i, name,
                                 suggestions?.tools[name] || [],
                                 toolRes[i],
                                 (r) => setToolRes((prev) => prev.map((p, idx) => (idx === i ? r : p))),
                                 () => removeTool(i)
                               )
                             )}
                           </div>
                         </>
                       )}

                       {techniqueNames.length > 0 && (
                         <>
                           <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-3">{t('import.techniquesCount', { count: techniqueNames.length })}</p>
                           <div className="space-y-3 mb-6">
                             {techniqueNames.map((name, i) =>
                               renderResolutionRow(
                                 'technique', i, name,
                                 suggestions?.techniques[name] || [],
                                 techniqueRes[i],
                                 (r) => setTechniqueRes((prev) => prev.map((p, idx) => (idx === i ? r : p))),
                                 () => removeTechnique(i)
                               )
                             )}
                           </div>
                         </>
                       )}

                       {draft.steps.length > 0 && (
                         <>
                           <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-3">{t('import.stepsCount', { count: draft.steps.length })}</p>
                           <div className="space-y-3 mb-6">
                             {draft.steps.map((step, i) => (
                               <div key={`step-${i}`} className="rounded-2xl border border-zinc-100 dark:border-zinc-800 p-4 bg-zinc-50/50 dark:bg-zinc-900/50 flex items-start justify-between gap-2">
                                 <div className="min-w-0">
                                   <p className="text-sm font-bold text-zinc-800 dark:text-zinc-200 break-words">{step.stepNumber}. {step.title || step.description.slice(0, 80)}</p>
                                   {step.title && <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 line-clamp-2">{stripMarkdown(step.description)}</p>}
                                 </div>
                                 {removeButton(() => removeStep(i))}
                               </div>
                             ))}
                           </div>
                         </>
                       )}

                       {draft.warnings.length > 0 && (
                         <div className="mb-6 space-y-1.5">
                           {draft.warnings.map((w, i) => (
                             <p key={i} className="text-[11px] text-zinc-400 dark:text-zinc-500 leading-snug">{w}</p>
                           ))}
                         </div>
                       )}
                       {error && (
                         <div className="mb-4 px-5 py-4 bg-red-50 border border-red-100 rounded-2xl text-sm text-red-600 font-medium">
                           {error}
                         </div>
                       )}
                       <button
                         onClick={handleConfirmAndCreate}
                         disabled={creating}
                         className="w-full py-4 bg-primary text-white rounded-2xl font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50 flex items-center justify-center gap-2"
                       >
                         <span className="material-symbols-outlined text-lg">{creating ? 'sync' : 'check'}</span>
                         {creating ? t('recipeCreate.creating') : t('import.createAndReview')}
                       </button>
                    </div>
                 </div>
               )}
            </div>
          </div>
      </div>
    </AppLayout>
  );
}
