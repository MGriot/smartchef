// ════════════════════════════════════════════════════════════════════════
// SmartChef — Menu print view
//
// The Planner's two kinds of menu on their own page, made for paper rather
// than the editor with its controls hidden (the same idea as
// pages/RecipeReport.tsx):
//   - an event menu is a centred menu card, one course after another, and a
//     day menu starts every further meal on a fresh sheet;
//   - a weekly plan is a grid — a column per day, a row per meal — printed
//     landscape so seven days fit across one sheet.
// What goes on the sheet is decided by lib/menuPrint.ts and lib/weekPrint.ts
// (pure, tested); this page fetches, lays out and prints through
// lib/print.ts, which knows how Android prints (the native plugin prints this
// very WebView, which is why this is a route and not a hidden iframe).
//
// Same constraints as the recipe report: the document scrolls, never an
// inner box; no <header>/<nav>/<footer>/<aside> in the sheet (index.css hides
// them on paper); photos would need .print-image (there are none here).
// ════════════════════════════════════════════════════════════════════════

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { apiFetch } from '../lib/api';
import { useStore } from '../store/app.store';
import { printPage, savePageAsPdf } from '../lib/print';
import { MENU_PAPER_SIZES, sheetSize, usePageRule } from '../lib/paperSize';
import {
  MAX_SCALE, MIN_FIT_SCALE, MIN_SCALE, SMALL_TEXT_SCALE,
  gapForScale, loadMenuPrintOptions, onePageArea, saveMenuPrintOptions, stepScale, type MenuPrintOptions,
} from '../lib/menuPrintOptions';
import { useFitScale } from '../hooks/useFitScale';
import { buildMenuCard } from '../lib/menuPrint';
import { buildWeekSheet } from '../lib/weekPrint';
import type { EventMealType } from '../lib/eventMenu';
import { SHOW_NOTES_KEY } from '../components/planner/EventMenu';
import { menuKind, type MenuDetail, type RecipeOption } from '../components/planner/types';
import PrintToolbar from '../components/PrintToolbar';
import { SmartChefMenuMark, SmartChefWatermark } from '../components/SmartChefLogo';

const SHOW_DRINKS_KEY = 'smartchef.planner.cardShowsDrinks';

export default function MenuPrint() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const contentLang = useStore((s) => s.contentLang);

  const [menu, setMenu] = useState<MenuDetail | null>(null);
  const [recipes, setRecipes] = useState<RecipeOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showNotes, setShowNotes] = useState<boolean>(() => {
    try { return localStorage.getItem(SHOW_NOTES_KEY) !== '0'; } catch { return true; }
  });
  const [showDrinks, setShowDrinks] = useState<boolean>(() => {
    try { return localStorage.getItem(SHOW_DRINKS_KEY) !== '0'; } catch { return true; }
  });
  const [busy, setBusy] = useState<'print' | 'pdf' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [savedPdf, setSavedPdf] = useState<string | null>(null);

  const isWeek = !!menu && menuKind(menu) === 'week';
  const orientation = isWeek ? 'landscape' : 'portrait';
  const kind = isWeek ? 'week' : 'card';
  const [allOptions, setAllOptions] = useState(() => ({
    card: loadMenuPrintOptions('card'),
    week: loadMenuPrintOptions('week'),
  }));
  const { paper, scale, onePage } = allOptions[kind];
  const setOptions = (change: Partial<MenuPrintOptions>) => {
    const next = { ...allOptions[kind], ...change };
    saveMenuPrintOptions(kind, next);
    setAllOptions({ ...allOptions, [kind]: next });
  };
  usePageRule(paper, orientation);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setMenu(null);
    setLoadError(null);
    (async () => {
      try {
        const res = await apiFetch(`/api/menus/${id}`);
        const json = await res.json();
        if (!res.ok || !json.data) throw new Error(t('print.menu.loadFailed'));
        if (!cancelled) setMenu(json.data);
      } catch (err) {
        console.error('Menu print: fetch failed:', err);
        if (!cancelled) setLoadError(err instanceof Error ? err.message : t('print.menu.loadFailed'));
      }
    })();
    return () => { cancelled = true; };
  }, [id, t]);

  // Translated recipe titles, as the Planner shows them.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch(`/api/recipes${contentLang ? `?lang=${contentLang}` : ''}`);
        const json = await res.json();
        if (!cancelled) setRecipes(json.data || []);
      } catch (err) {
        console.error('Menu print: recipes fetch failed:', err);
      }
    })();
    return () => { cancelled = true; };
  }, [contentLang]);

  const titleFor = (item: { recipeId: string; recipe_title: string }) => {
    const r = recipes.find((x) => x.id === item.recipeId);
    return r ? r.translated_title || r.title : item.recipe_title;
  };
  const mealName = (m: EventMealType) => t(`planner.mealTypes.${m}`);

  const card = useMemo(() => (menu && !isWeek
    ? buildMenuCard(menu, {
        showNotes,
        showDrinks,
        locale: i18n.language,
        mealName,
        otherDishesLabel: t('planner.event.otherDishes'),
        titleFor,
      })
    : null), [menu, isWeek, showNotes, showDrinks, recipes, t]); // eslint-disable-line react-hooks/exhaustive-deps
  const hasDrinks = !!menu && !isWeek && (menu.courses ?? []).some((c) => c.drink);

  const week = useMemo(() => (menu && isWeek
    ? buildWeekSheet({ ...menu, items: menu.items }, { locale: i18n.language, showNotes, mealName, titleFor })
    : null), [menu, isWeek, showNotes, recipes, t]); // eslint-disable-line react-hooks/exhaustive-deps

  const contentRef = useRef<HTMLDivElement>(null);
  const fitted = useFitScale(contentRef, {
    active: onePage,
    max: scale,
    ...onePageArea(paper, orientation),
    content: card ?? week,
  });
  const textScale = fitted ?? MIN_FIT_SCALE;
  const limitedByPage = onePage && textScale < scale;

  const toggleNotes = (value: boolean) => {
    setShowNotes(value);
    try { localStorage.setItem(SHOW_NOTES_KEY, value ? '1' : '0'); } catch { /* ignore */ }
  };

  const toggleDrinks = (value: boolean) => {
    setShowDrinks(value);
    try { localStorage.setItem(SHOW_DRINKS_KEY, value ? '1' : '0'); } catch { /* ignore */ }
  };

  const handlePrint = async () => {
    if (!menu) return;
    setBusy('print');
    setActionError(null);
    try {
      await printPage(menu.name, { pageSize: paper, landscape: isWeek });
    } catch (err) {
      console.error('Menu print: print failed:', err);
      setActionError(t('print.report.printFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleSavePdf = async () => {
    if (!menu) return;
    setBusy('pdf');
    setActionError(null);
    setSavedPdf(null);
    try {
      const saved = await savePageAsPdf(menu.name, {
        footerLabel: `${menu.name} · SmartChef`,
        dialogTitle: t('print.report.savePdf'),
        pageSize: paper,
        landscape: isWeek,
      });
      if (saved) setSavedPdf(saved);
    } catch (err) {
      console.error('Menu print: PDF export failed:', err);
      setActionError(t('print.report.printFailed'));
    } finally {
      setBusy(null);
    }
  };

  /* ── The tab title seeds every "Save as PDF" filename ──────────── */
  useEffect(() => {
    if (!menu) return;
    const previous = document.title;
    document.title = menu.name;
    return () => { document.title = previous; };
  }, [menu?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  const sheet = sheetSize(paper, orientation);
  const sheetWidth = `${sheet.width}mm`;
  // The bar needs more room than an A5 sheet is wide.
  const toolbarWidth = `${Math.max(sheet.width, 210)}mm`;
  const sheetStyle = { maxWidth: sheetWidth, '--sheet-height': `${sheet.height}mm` } as CSSProperties;
  const scaleStyle = {
    zoom: textScale,
    '--print-scale': textScale,
    '--print-gap': onePage ? gapForScale(textScale) : 1,
  } as CSSProperties;
  const onePageClass = onePage ? ' print-sheet-one-page' : '';

  return (
    <div className="recipe-report-page min-h-screen bg-zinc-200 dark:bg-zinc-950">
      <PrintToolbar
        title={t(isWeek ? 'print.week.pageTitle' : 'print.menu.pageTitle')}
        onBack={() => (window.history.length > 1 ? navigate(-1) : navigate('/planner'))}
        paper={paper}
        papers={MENU_PAPER_SIZES}
        onPaperChange={(size) => setOptions({ paper: size })}
        maxWidth={toolbarWidth}
        disabled={!menu || busy !== null}
        onPrint={handlePrint}
        onSavePdf={handleSavePdf}
        error={actionError}
        savedTo={savedPdf}
      >
        <div className="flex items-center gap-1" role="group" aria-label={t('print.menu.textSize')}>
          <span className="mr-1 text-[10px] font-black uppercase tracking-widest text-zinc-400 dark:text-zinc-500">{t('print.menu.textSize')}</span>
          <button
            type="button"
            onClick={() => setOptions({ scale: stepScale(textScale, -1) })}
            disabled={textScale <= MIN_SCALE}
            aria-label={t('print.menu.textSmaller')}
            className="w-8 h-8 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-xs font-black text-zinc-700 dark:text-zinc-200 disabled:opacity-40"
          >
            A−
          </button>
          <span className="w-11 text-center text-xs font-bold tabular-nums text-zinc-700 dark:text-zinc-200" aria-live="polite">
            {Math.round(textScale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setOptions({ scale: stepScale(textScale, 1) })}
            disabled={limitedByPage || textScale >= MAX_SCALE}
            aria-label={t('print.menu.textLarger')}
            className="w-8 h-8 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-sm font-black text-zinc-700 dark:text-zinc-200 disabled:opacity-40"
          >
            A+
          </button>
        </div>
        <label
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer border transition-colors ${
            onePage
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400'
          }`}
        >
          <input
            type="checkbox"
            className="accent-primary w-3.5 h-3.5"
            checked={onePage}
            // Turning it on starts from full size: what fits decides.
            onChange={(e) => setOptions(e.target.checked ? { onePage: true, scale: Math.max(1, scale) } : { onePage: false, scale: 1 })}
          />
          {t('print.menu.onePage')}
        </label>
        <label
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer border transition-colors ${
            showNotes
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400'
          }`}
        >
          <input
            type="checkbox"
            className="accent-primary w-3.5 h-3.5"
            checked={showNotes}
            onChange={(e) => toggleNotes(e.target.checked)}
          />
          {t(isWeek ? 'print.week.showNotes' : 'print.menu.showNotes')}
        </label>
        {hasDrinks && (
          <label
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer border transition-colors ${
              showDrinks
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400'
            }`}
          >
            <input
              type="checkbox"
              className="accent-primary w-3.5 h-3.5"
              checked={showDrinks}
              onChange={(e) => toggleDrinks(e.target.checked)}
            />
            {t('print.menu.showDrinks')}
          </label>
        )}
        {onePage && (fitted === null || textScale < SMALL_TEXT_SCALE) && (
          <p className="w-full text-xs text-amber-700 dark:text-amber-400" role="status">
            {t(fitted === null ? 'print.menu.doesNotFit' : 'print.menu.tinyText')}
          </p>
        )}
      </PrintToolbar>

      <div className="recipe-report-sheet-wrap px-0 sm:px-4 py-0 sm:py-8">
        {loadError ? (
          <p className="mx-auto p-8 text-sm text-red-600" style={{ maxWidth: sheetWidth }}>{loadError}</p>
        ) : !menu ? (
          <p className="mx-auto p-8 text-sm text-zinc-500 animate-pulse" style={{ maxWidth: sheetWidth }}>{t('common.loading')}</p>
        ) : card ? (
          <div
            className={`print-sheet${onePageClass} mx-auto bg-white text-zinc-900 shadow-xl sm:rounded-sm px-5 py-6 sm:px-[14mm] sm:py-[14mm]`}
            style={sheetStyle}
          >
            <div ref={contentRef} style={scaleStyle}>
            <div className="menu-card">
              <h1 className="menu-card-title">{card.title}</h1>
              {card.kicker && <p className="menu-card-kicker">{card.kicker}</p>}
              {card.intro && <p className="menu-card-intro">{card.intro}</p>}
              <div className="menu-card-rule" aria-hidden="true" />
              {card.sections.map((section, i) => (
                <section key={i} className={`menu-card-course${section.startsNewPage && !onePage ? ' print-break-before' : ''}`}>
                  {section.mealHeading && <h2 className="menu-card-kicker menu-card-meal">{section.mealHeading}</h2>}
                  <h2 className="menu-card-course-name">{section.courseName}</h2>
                  {section.dishes.map((dish) => (
                    <div key={dish.id} className="menu-card-dish">
                      <p className="menu-card-dish-name">{dish.name}</p>
                      {dish.note && <p className="menu-card-dish-note">{dish.note}</p>}
                    </div>
                  ))}
                  {section.drink && (
                    <p className="menu-card-drink">
                      <svg className="menu-card-glass" viewBox="0 0 16 24" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={t('print.menu.pairedWith')}>
                        <path d="M4 1.5 H12 C13.5 8 12 12.5 8 12.5 C4 12.5 2.5 8 4 1.5 Z M8 12.5 V22 M4.5 22 H11.5 M3.2 6.5 H12.8" />
                      </svg>
                      <span className="menu-card-drink-name">{section.drink.name}</span>
                      {section.drink.note && <span className="menu-card-drink-note">{section.drink.note}</span>}
                    </p>
                  )}
                </section>
              ))}
              <div className="menu-card-rule" aria-hidden="true" />
              <SmartChefMenuMark className="menu-card-logo" />
            </div>
            </div>
          </div>
        ) : week ? (
          <div
            className={`print-sheet${onePageClass} mx-auto bg-white text-zinc-900 shadow-xl sm:rounded-sm px-5 py-6 sm:px-[14mm] sm:py-[14mm]`}
            style={sheetStyle}
          >
            <div ref={contentRef} className="week-sheet" style={scaleStyle}>
            <div className="week-sheet-heading">
              <h1 className="week-sheet-title">{week.title}</h1>
              {week.weekStart && <p className="week-sheet-sub">{t('print.week.weekOf', { date: week.weekStart })}</p>}
              {week.notes && <p className="week-sheet-notes">{week.notes}</p>}
            </div>
            {week.empty ? (
              <p className="week-sheet-empty">{t('print.week.empty')}</p>
            ) : (
              <table className="week-table">
                <thead>
                  <tr>
                    <th className="week-meal-col" aria-hidden="true" />
                    {week.days.map((d) => (
                      <th key={d.idx}>
                        <span className="week-day-name">{d.label}</span>
                        {d.date && <span className="week-day-date">{d.date}</span>}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {week.rows.map((row) => (
                    <tr key={row.meal}>
                      <th scope="row" className="week-meal-col">{row.label}</th>
                      {row.cells.map((cell, di) => (
                        <td key={di}>
                          {cell.map((dish) => (
                            <div key={dish.id} className="week-dish">
                              <p className="week-dish-name">{dish.name}</p>
                              <p className="week-dish-servings">{t('planner.servingsCount', { count: dish.servings })}</p>
                              {dish.note && <p className="week-dish-note">{dish.note}</p>}
                            </div>
                          ))}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="mt-4 flex justify-center">
              <SmartChefWatermark />
            </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
