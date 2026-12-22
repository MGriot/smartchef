import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { parseSources, type RecipeSource } from '../lib/recipeSources';

export type RecipeSourceEntry = RecipeSource;

interface RecipeSourcesEditorProps {
  sources: RecipeSourceEntry[];
  onChange: (sources: RecipeSourceEntry[]) => void;
}

export const SOURCE_TYPE_META: Record<RecipeSourceEntry['type'], { labelKey: string; icon: string }> = {
  url: { labelKey: 'editors.sourceTypeUrl', icon: 'link' },
  book: { labelKey: 'editors.sourceTypeBook', icon: 'menu_book' },
  video: { labelKey: 'editors.sourceTypeVideo', icon: 'play_circle' },
  other: { labelKey: 'editors.sourceTypeOther', icon: 'bookmark' },
};

const FIELD_CLASS = 'w-full px-3 py-2.5 bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-700 focus:ring-2 focus:ring-primary/20 text-sm font-medium';
const CAPTION_CLASS = 'block text-[9px] uppercase font-bold text-zinc-400 dark:text-zinc-500 mb-1';

/** Type, label and link of one reference: the same fields add a new one and
 *  change an existing one. Enter in either text field submits. */
function SourceFields({ value, onChange, onSubmit, submitIcon, submitLabel, disabled, autoFocus }: {
  value: RecipeSourceEntry;
  onChange: (value: RecipeSourceEntry) => void;
  onSubmit: () => void;
  submitIcon: string;
  submitLabel: string;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const { t } = useTranslation();
  const submitOnEnter = (e: KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (!disabled) onSubmit();
  };
  return (
    <div className="flex flex-wrap gap-2 items-end">
      <label>
        <span className={CAPTION_CLASS}>{t('editors.sourceType')}</span>
        <select
          value={value.type}
          onChange={e => onChange({ ...value, type: e.target.value as RecipeSourceEntry['type'] })}
          className={`${FIELD_CLASS} pr-9`}
        >
          {(Object.keys(SOURCE_TYPE_META) as RecipeSourceEntry['type'][]).map(type => (
            <option key={type} value={type}>{t(SOURCE_TYPE_META[type].labelKey)}</option>
          ))}
        </select>
      </label>
      <label className="flex-1 min-w-[140px]">
        <span className={CAPTION_CLASS}>{t('editors.sourceLabel')}</span>
        <input
          type="text" value={value.label ?? ''} autoFocus={autoFocus}
          onChange={e => onChange({ ...value, label: e.target.value })}
          onKeyDown={submitOnEnter}
          placeholder={value.type === 'book' ? t('editors.sourceLabelBookPlaceholder') : t('editors.sourceLabelPlaceholder')}
          className={FIELD_CLASS}
        />
      </label>
      <label className="flex-1 min-w-[140px]">
        <span className={CAPTION_CLASS}>{t('editors.sourceUrl')}</span>
        <input
          type="url" value={value.url ?? ''}
          onChange={e => onChange({ ...value, url: e.target.value })}
          onKeyDown={submitOnEnter}
          placeholder={t('editors.urlPlaceholder')}
          className={FIELD_CLASS}
        />
      </label>
      <button
        type="button" onClick={onSubmit} disabled={disabled} aria-label={submitLabel} title={submitLabel}
        className="w-10 h-10 rounded-xl bg-zinc-900 text-white flex items-center justify-center disabled:opacity-30 shrink-0"
      >
        <span className="material-symbols-outlined text-lg">{submitIcon}</span>
      </button>
    </div>
  );
}

const EMPTY_SOURCE: RecipeSourceEntry = { type: 'url' };
const isBlank = (s: RecipeSourceEntry) => !s.label?.trim() && !s.url?.trim();

/**
 * Add, change or remove the source references of a recipe — a link, a book
 * citation, a video, or anything else — distinct from the single
 * LLM-import `sourceUrl` field.
 *
 * Changes to an existing reference reach the recipe draft as they are typed,
 * so saving the recipe with a row still open keeps them.
 */
export default function RecipeSourcesEditor({ sources, onChange }: RecipeSourcesEditorProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(EMPTY_SOURCE);
  const [editing, setEditing] = useState<number | null>(null);

  const addSource = () => {
    onChange([...sources, ...parseSources([draft])]);
    setDraft(EMPTY_SOURCE);
  };

  /** Closes the open row, tidying its text; one left blank is dropped. */
  const finishEditing = () => {
    onChange(parseSources(sources));
    setEditing(null);
  };

  const removeSource = (idx: number) => {
    onChange(sources.filter((_, i) => i !== idx));
    setEditing(open => (open === null || open === idx ? null : open > idx ? open - 1 : open));
  };

  return (
    <div>
      <div className="mb-3">
        <SourceFields
          value={draft} onChange={setDraft} onSubmit={addSource}
          submitIcon="add" submitLabel={t('common.add')} disabled={isBlank(draft)}
        />
      </div>
      {sources.length > 0 && (
        <div className="space-y-2">
          {sources.map((s, idx) => {
            const meta = SOURCE_TYPE_META[s.type] || SOURCE_TYPE_META.other;
            if (editing === idx) {
              return (
                <div key={idx} className="px-4 py-3 bg-zinc-50 dark:bg-zinc-900 rounded-xl border border-primary/40">
                  <SourceFields
                    value={s} autoFocus
                    onChange={next => onChange(sources.map((x, i) => (i === idx ? next : x)))}
                    onSubmit={finishEditing} submitIcon="check" submitLabel={t('common.close')}
                  />
                </div>
              );
            }
            return (
              <div key={idx} className="flex items-center gap-3 px-4 py-2.5 bg-zinc-50 dark:bg-zinc-900 rounded-xl border border-zinc-100 dark:border-zinc-800">
                <span className="material-symbols-outlined text-primary text-lg shrink-0">{meta.icon}</span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-zinc-700 dark:text-zinc-300 truncate">{s.label || s.url || t(meta.labelKey)}</p>
                  {s.url && s.label && <p className="text-xs text-zinc-400 dark:text-zinc-500 truncate">{s.url}</p>}
                </div>
                <button
                  type="button" onClick={() => setEditing(idx)} aria-label={t('common.edit')} title={t('common.edit')}
                  className="w-9 h-9 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-300 flex items-center justify-center hover:bg-zinc-200 dark:hover:bg-zinc-700 shrink-0"
                >
                  <span className="material-symbols-outlined text-sm">edit</span>
                </button>
                <button
                  type="button" onClick={() => removeSource(idx)} aria-label={t('common.delete')} title={t('common.delete')}
                  className="w-9 h-9 rounded-full bg-red-50 text-red-400 flex items-center justify-center hover:bg-red-100 shrink-0"
                >
                  <span className="material-symbols-outlined text-sm">delete</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
