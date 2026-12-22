import { formatQuantityWithUnit } from '../lib/ingredientAmount';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import AppLayout from '../components/AppLayout';
import RenderFaIcon from '../components/RenderFaIcon';
import Autocomplete from '../components/Autocomplete';
import CoverImage from '../components/CoverImage';
import { useStore } from '../store/app.store';
import { apiFetch } from '../lib/api';
import { useOnSynced } from '../hooks/useOnSynced';
import { useLiveShoppingList } from '../hooks/useLiveShoppingList';
import { canPrint } from '../lib/print';
import { useFileExport } from '../hooks/useFileExport';
import { slugForFilename } from '../lib/fileExport';
import {
  displayName as itemName, formatQty as itemQty, groupByAisle,
  type ShoppingListDetail, type ShoppingListItem,
} from '../lib/shoppingPrint';
import { useNavigate } from 'react-router-dom';

interface MenuSummary {
  id: string;
  name: string;
  week_start: string;
}

interface RecipeOption {
  id: string;
  title: string;
  translated_title?: string | null;
}

interface ShoppingListSummary {
  id: string;
  name: string;
  menu_id: string | null;
  item_count: string | number;
  created_at: string;
}

const OPEN_LIST_KEY = 'smartchef.shopping.openList';

/** One line of the open list: tick, name, a note under it, amount. A ticked
 *  one says who took it instead of what it is for. */
function ItemRow({ item, name, quantity, note, notNeeded, onToggle }: {
  item: ShoppingListItem; name: string; quantity: string; note?: string; notNeeded?: boolean; onToggle: (checked: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <label className="flex items-center gap-4 py-3.5 px-2 cursor-pointer">
      <input
        type="checkbox" checked={item.isChecked}
        onChange={e => onToggle(e.target.checked)}
        className={`w-5 h-5 rounded border-zinc-300 dark:border-zinc-600 text-primary focus:ring-primary/30 shrink-0 ${item.isChecked ? 'opacity-40' : ''}`}
      />
      <div className="flex-1 min-w-0">
        <p className={`text-sm font-bold text-zinc-800 dark:text-zinc-200 ${item.isChecked ? 'line-through opacity-40' : ''}`}>{name}</p>
        {item.isChecked && item.checkedBy ? (
          <p className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 font-semibold">
            <CoverImage src={item.checkedByAvatarUrl} alt="" className="w-4 h-4 rounded-full object-cover shrink-0" fallbackSrc="/chef.svg" />
            <span className="truncate">
              {t('shopping.takenBy', { name: item.checkedBy })}
              {item.checkedAt && ` · ${new Date(item.checkedAt).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })}`}
            </span>
          </p>
        ) : note && (
          <p className={`text-[11px] text-zinc-400 dark:text-zinc-500 font-medium truncate ${item.isChecked ? 'opacity-40' : ''}`}>{note}</p>
        )}
        {item.isChecked && notNeeded && (
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-medium">{t('shopping.notNeeded')}</p>
        )}
      </div>
      <span className={`text-sm text-zinc-500 dark:text-zinc-400 font-semibold tabular-nums shrink-0 ${item.isChecked ? 'opacity-40' : ''}`}>{quantity}</span>
    </label>
  );
}

export default function ShoppingList() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const displayName = (item: ShoppingListItem) => itemName(item, (k) => t(k));
  const formatQty = (item: ShoppingListItem) => itemQty(item, (k) => t(k));
  const cart = useStore((s) => s.shoppingCart);
  const removeFromCart = useStore((s) => s.removeFromShoppingCart);
  const updateCartServings = useStore((s) => s.updateShoppingCartServings);
  const addToCart = useStore((s) => s.addToShoppingCart);
  const clearCart = useStore((s) => s.clearShoppingCart);
  const contentLang = useStore((s) => s.contentLang);
  const account = useStore((s) => s.account);
  const langQuery = contentLang ? `?lang=${contentLang}` : '';

  const [menus, setMenus] = useState<MenuSummary[]>([]);
  const [selectedMenuId, setSelectedMenuId] = useState('');
  const [allRecipes, setAllRecipes] = useState<RecipeOption[]>([]);
  const [pickerRecipeId, setPickerRecipeId] = useState('');
  const [pickerServings, setPickerServings] = useState(4);

  const [pastLists, setPastLists] = useState<ShoppingListSummary[]>([]);
  const [activeList, setActiveList] = useState<ShoppingListDetail | null>(null);
  const [viewMode, setViewMode] = useState<'ingredient' | 'recipe'>('ingredient');
  const [generating, setGenerating] = useState(false);
  // Generation used to fail entirely into console.error, which is how a
  // missing offline route read as "the button does nothing" instead of as
  // an error. Anything that stops a list being generated says so here.
  const [error, setError] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);
  /** What the last update from the menu did, until the list is left. */
  const [updateNote, setUpdateNote] = useState<string | null>(null);
  const { exportFile, sheet: exportSheet } = useFileExport();

  const fetchMenus = async () => {
    try {
      const res = await apiFetch('/api/menus');
      const json = await res.json();
      setMenus(json.data || []);
    } catch (err) { console.error('Failed to fetch menus:', err); }
  };

  const fetchPastLists = async () => {
    try {
      const res = await apiFetch('/api/shopping');
      const json = await res.json();
      setPastLists(json.data || []);
    } catch (err) { console.error('Failed to fetch shopping lists:', err); }
  };

  useEffect(() => {
    fetchMenus();
    fetchPastLists();
    // Back from the print page reopens the list that was on screen.
    try {
      const open = sessionStorage.getItem(OPEN_LIST_KEY);
      if (open) openList(open);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    try {
      if (activeList) sessionStorage.setItem(OPEN_LIST_KEY, activeList.id);
      else sessionStorage.removeItem(OPEN_LIST_KEY);
    } catch { /* ignore */ }
    setUpdateNote(null);
    setError(null);
  }, [activeList?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    (async () => {
      try {
        const res = await apiFetch(`/api/recipes${contentLang ? `?lang=${contentLang}` : ''}`);
        const json = await res.json();
        setAllRecipes(json.data || []);
      } catch (err) { console.error('Failed to fetch recipes:', err); }
    })();
  }, [contentLang]);

  /** How many ticks were made here, and how many are saved by now. */
  const ticks = useRef({ made: 0, saved: 0 });

  /** Re-reads the open list in place: whichever way it is being read stays.
   *  An answer that may be older than a tick made here is not shown. */
  const refreshOpenList = async () => {
    if (!activeList) return;
    const { made, saved } = ticks.current;
    try {
      const res = await apiFetch(`/api/shopping/${activeList.id}${langQuery}`);
      if (!res.ok && res.status !== 404) return;
      const json = await res.json();
      if (made !== saved || ticks.current.made !== made) return;
      setActiveList((open) => (open?.id === activeList.id ? json.data ?? null : open));
    } catch (err) {
      console.error('Failed to refresh the shopping list:', err);
    }
  };

  useEffect(() => { void refreshOpenList(); }, [contentLang]); // eslint-disable-line react-hooks/exhaustive-deps

  const sendTickSoon = useLiveShoppingList(activeList?.id, refreshOpenList);

  useOnSynced(() => {
    void fetchMenus();
    void fetchPastLists();
    void refreshOpenList();
  });

  const openList = async (id: string) => {
    try {
      const res = await apiFetch(`/api/shopping/${id}${langQuery}`);
      const json = await res.json();
      setActiveList(json.data);
      setViewMode('ingredient');
    } catch (err) { console.error('Failed to load shopping list:', err); }
  };

  const handleGenerateFromMenu = async () => {
    if (!selectedMenuId) return;
    setGenerating(true);
    setError(null);
    try {
      const menuName = menus.find(m => m.id === selectedMenuId)?.name || t('shopping.menuFallback');
      const res = await apiFetch(`/api/shopping/generate${langQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ menuId: selectedMenuId, listName: t('shopping.listFromMenu', { menu: menuName }) }),
      });
      const json = await res.json();
      if (res.ok) {
        setActiveList(json.data);
        setViewMode('ingredient');
        await fetchPastLists();
      } else {
        setError(typeof json.error === 'string' ? json.error : JSON.stringify(json.error || json));
      }
    } catch (err) {
      console.error('Generate from menu failed:', err);
      setError(err instanceof Error ? err.message : t('shopping.generateFailed'));
    } finally {
      setGenerating(false);
    }
  };

  const handleGenerateFromCart = async () => {
    if (cart.length === 0) return;
    setGenerating(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/shopping/generate${langQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipes: cart.map(c => ({ recipeId: c.recipeId, servings: c.servings })),
          listName: t('shopping.heading'),
        }),
      });
      const json = await res.json();
      if (res.ok) {
        setActiveList(json.data);
        setViewMode('ingredient');
        clearCart();
        await fetchPastLists();
      } else {
        setError(typeof json.error === 'string' ? json.error : JSON.stringify(json.error || json));
      }
    } catch (err) {
      console.error('Generate from cart failed:', err);
      setError(err instanceof Error ? err.message : t('shopping.generateFailed'));
    } finally {
      setGenerating(false);
    }
  };

  const handleAddToCart = () => {
    if (!pickerRecipeId) return;
    const recipe = allRecipes.find(r => r.id === pickerRecipeId);
    if (!recipe) return;
    addToCart({ recipeId: recipe.id, title: recipe.translated_title || recipe.title, servings: pickerServings });
    setPickerRecipeId('');
    setPickerServings(4);
  };

  const handleToggleCheck = async (itemId: string, checked: boolean) => {
    if (!activeList) return;
    const who = checked
      ? { checkedBy: account?.name, checkedByAvatarUrl: account?.avatarUrl ?? undefined, checkedAt: new Date().toISOString() }
      : { checkedBy: undefined, checkedByAvatarUrl: undefined, checkedAt: undefined };
    setActiveList((open) => open && { ...open, items: open.items.map(it => it.id === itemId ? { ...it, isChecked: checked, ...who } : it) });
    ticks.current.made += 1;
    try {
      const res = await apiFetch(`/api/shopping/${activeList.id}/items/${itemId}/check`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checked }),
      });
      if (!res.ok) throw new Error(`Tick not saved (${res.status})`);
      sendTickSoon();
    } catch (err) {
      console.error('Failed to update item:', err);
    } finally {
      ticks.current.saved += 1;
      // A refresh skipped while this was being saved is made up for here.
      if (ticks.current.saved === ticks.current.made) void refreshOpenList();
    }
  };

  const handleUpdateFromMenu = async () => {
    if (!activeList) return;
    setUpdating(true);
    setError(null);
    setUpdateNote(null);
    // Counted as a tick: a refresh already on its way holds the old list.
    ticks.current.made += 1;
    try {
      const res = await apiFetch(`/api/shopping/${activeList.id}/update${langQuery}`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) {
        setError(typeof json.error === 'string' ? json.error : t('shopping.updateFailed'));
        return;
      }
      const after: ShoppingListDetail = json.data;
      const before = new Map(activeList.items.map(i => [i.id, formatQty(i)]));
      const added = after.items.filter(i => !before.has(i.id)).length;
      const changed = after.items.filter(i => before.has(i.id) && before.get(i.id) !== formatQty(i)).length;
      const removed = before.size - (after.items.length - added);
      setActiveList((open) => (open?.id === after.id ? after : open));
      setUpdateNote(added || changed || removed ? t('shopping.updated', { added, changed, removed }) : t('shopping.upToDate'));
      void fetchPastLists();
      sendTickSoon();
    } catch (err) {
      console.error('Shopping list update failed:', err);
      setError(t('shopping.updateFailed'));
    } finally {
      ticks.current.saved += 1;
      setUpdating(false);
    }
  };

  const handleDeleteList = async () => {
    if (!activeList) return;
    if (!window.confirm(t('shopping.confirmDelete', { name: activeList.name }))) return;
    try {
      const res = await apiFetch(`/api/shopping/${activeList.id}`, { method: 'DELETE' });
      if (res.ok) {
        setActiveList(null);
        await fetchPastLists();
      }
    } catch (err) { console.error('Delete failed:', err); }
  };

  /* Fetched and handed over through lib/fileExport.ts rather than linked:
     a plain <a href="/api/…"> only ever worked against a server, so in
     standalone mode (and on Android, where nothing catches a download) the
     button led nowhere. The server answers with the Markdown itself, the
     local router with { markdown } as JSON. */
  const handleExportList = async () => {
    if (!activeList) return;
    setError(null);
    try {
      const res = await apiFetch(`/api/shopping/${activeList.id}/export${langQuery}`);
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const isJson = (res.headers.get('content-type') || '').includes('application/json');
      const markdown = isJson ? (await res.json()).data?.markdown : await res.text();
      if (typeof markdown !== 'string') throw new Error('Export returned no list');
      await exportFile({
        fileName: `${slugForFilename(activeList.name, 'shopping-list')}.md`,
        mimeType: 'text/markdown',
        data: markdown,
      });
    } catch (err) {
      console.error('Shopping list export failed:', err);
      setError(t('errors.exportFailed'));
    }
  };

  const progress = useMemo(() => {
    if (!activeList) return { checked: 0, total: 0 };
    return { checked: activeList.items.filter(i => i.isChecked).length, total: activeList.items.length };
  }, [activeList]);

  /** Taken, but no recipe of the menu asks for it any more. */
  const neededIds = useMemo(
    () => new Set(activeList?.items.filter(i => i.sourceDetails.length > 0).map(i => i.ingredientId)), [activeList],
  );

  const byRecipe = useMemo(() => {
    if (!activeList) return [];
    const map = new Map<string, { recipeTitle: string; items: (ShoppingListItem & { forQuantity: string })[] }>();
    for (const item of activeList.items) {
      for (const src of item.sourceDetails) {
        if (!map.has(src.recipeId)) map.set(src.recipeId, { recipeTitle: src.recipeTitle, items: [] });
        map.get(src.recipeId)!.items.push({ ...item, forQuantity: formatQuantityWithUnit(src.quantity, src.unitSymbol) });
      }
    }
    return Array.from(map.entries()).map(([recipeId, v]) => ({ recipeId, ...v }));
  }, [activeList]);

  return (
    <AppLayout>
      {exportSheet}
      <div className="px-8 lg:px-12 py-10 max-w-6xl mx-auto">
        {!activeList ? (
          <>
            <div className="mb-10">
              <h1 className="text-5xl font-black text-zinc-900 dark:text-zinc-100 tracking-tight leading-none mb-2">{t('shopping.heading')}</h1>
              <p className="text-zinc-500 dark:text-zinc-400 max-w-xl">{t('shopping.subtitle')}</p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-10">
              {/* From a menu */}
              <div className="bg-white dark:bg-zinc-900 rounded-3xl p-8 shadow-[0_1px_8px_rgba(0,0,0,0.04)] border border-zinc-100 dark:border-zinc-800">
                <h3 className="font-headline font-bold text-xl mb-1">{t('shopping.fromMenu')}</h3>
                <p className="text-zinc-400 dark:text-zinc-500 text-sm mb-5">{t('shopping.fromMenuHint')}</p>
                {menus.length === 0 ? (
                  <p className="text-sm text-zinc-400 dark:text-zinc-500 italic">{t('shopping.noMenus')}</p>
                ) : (
                  <>
                    <select
                      value={selectedMenuId}
                      onChange={e => setSelectedMenuId(e.target.value)}
                      className="w-full px-5 py-3 bg-zinc-50 dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-sm font-bold mb-4"
                    >
                      <option value="">{t('shopping.selectMenu')}</option>
                      {menus.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                    <button
                      onClick={handleGenerateFromMenu}
                      disabled={!selectedMenuId || generating}
                      className="w-full py-3.5 bg-primary text-white rounded-xl font-bold shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all disabled:opacity-40 flex items-center justify-center gap-2"
                    >
                      <span className="material-symbols-outlined text-lg">auto_awesome</span>
                      {generating ? t('shopping.generating') : t('shopping.generate')}
                    </button>
                  </>
                )}
              </div>

              {/* From cart */}
              <div className="bg-white dark:bg-zinc-900 rounded-3xl p-8 shadow-[0_1px_8px_rgba(0,0,0,0.04)] border border-zinc-100 dark:border-zinc-800">
                <h3 className="font-headline font-bold text-xl mb-1">{t('shopping.fromRecipes')}</h3>
                <p className="text-zinc-400 dark:text-zinc-500 text-sm mb-5">{t('shopping.fromRecipesHint')}</p>

                <div className="flex gap-2 mb-4">
                  <div className="flex-1">
                    <Autocomplete
                      value={pickerRecipeId}
                      options={allRecipes.map(r => ({ id: r.id, label: r.translated_title || r.title }))}
                      onSelect={(id) => setPickerRecipeId(id)}
                      onClear={() => setPickerRecipeId('')}
                      placeholder={t('shopping.searchRecipes')}
                      className="w-full px-4 py-3 bg-zinc-50 dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-sm font-bold"
                    />
                  </div>
                  <input
                    type="number" min={1} value={pickerServings}
                    onChange={e => setPickerServings(parseInt(e.target.value) || 1)}
                    className="w-16 px-2 py-3 bg-zinc-50 dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-sm font-bold text-center"
                  />
                  <button
                    onClick={handleAddToCart}
                    disabled={!pickerRecipeId}
                    className="w-11 h-11 rounded-xl bg-zinc-900 text-white flex items-center justify-center disabled:opacity-30 shrink-0"
                  >
                    <span className="material-symbols-outlined text-lg">add</span>
                  </button>
                </div>

                {cart.length === 0 ? (
                  <p className="text-sm text-zinc-300 dark:text-zinc-600 italic text-center py-4">{t('shopping.noRecipes')}</p>
                ) : (
                  <div className="space-y-2 mb-4">
                    {cart.map(c => (
                      <div key={c.recipeId} className="flex items-center justify-between gap-2 bg-zinc-50 dark:bg-zinc-900 rounded-xl px-4 py-2.5">
                        <span className="text-sm font-bold text-zinc-800 dark:text-zinc-200 truncate">{c.title}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <input
                            type="number" min={1} value={c.servings}
                            onChange={e => updateCartServings(c.recipeId, parseInt(e.target.value) || 1)}
                            className="w-14 px-2 py-1 bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-bold text-center"
                          />
                          <button onClick={() => removeFromCart(c.recipeId)} className="text-zinc-400 dark:text-zinc-500 hover:text-red-500">
                            <span className="material-symbols-outlined text-lg">close</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <button
                  onClick={handleGenerateFromCart}
                  disabled={cart.length === 0 || generating}
                  className="w-full py-3.5 bg-primary text-white rounded-xl font-bold shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all disabled:opacity-40 flex items-center justify-center gap-2"
                >
                  <span className="material-symbols-outlined text-lg">auto_awesome</span>
                  {generating ? t('shopping.generating') : t('shopping.generate')}
                </button>
              </div>
            </div>

            {error && (
              <p className="px-5 py-4 bg-red-50 dark:bg-red-950/30 border border-red-100 dark:border-red-900/50 rounded-2xl text-sm font-medium text-red-600 dark:text-red-400">
                {error}
              </p>
            )}

            {/* Past lists */}
            {pastLists.length > 0 && (
              <div>
                <h3 className="font-headline font-bold text-xl mb-4">{t('shopping.recentLists')}</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                  {pastLists.map(l => (
                    <button
                      key={l.id}
                      onClick={() => openList(l.id)}
                      className="text-left bg-white dark:bg-zinc-900 rounded-2xl p-5 shadow-[0_1px_8px_rgba(0,0,0,0.04)] border border-zinc-100 dark:border-zinc-800 hover:border-primary/30 transition-all"
                    >
                      <p className="font-bold text-zinc-800 dark:text-zinc-200 truncate mb-1">{l.name}</p>
                      <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium">{t('shopping.itemCount', { count: Number(l.item_count) })} · {new Date(l.created_at).toLocaleDateString(i18n.language)}</p>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-y-2 mb-2 no-print">
              <button onClick={() => setActiveList(null)} className="flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400 hover:text-primary transition-colors text-sm font-bold">
                <span className="material-symbols-outlined text-lg">arrow_back</span>
                {t('common.back')}
              </button>
              <div className="flex flex-wrap items-center gap-3">
                {menus.some(m => m.id === activeList.menuId) && (
                  <button
                    onClick={handleUpdateFromMenu}
                    disabled={updating}
                    className="flex items-center gap-1.5 px-4 py-2 bg-primary/10 text-primary rounded-full text-xs font-bold hover:bg-primary/20 transition-colors disabled:opacity-40"
                  >
                    <span className="material-symbols-outlined text-sm">sync</span>
                    {updating ? t('shopping.updating') : t('shopping.updateFromMenu')}
                  </button>
                )}
                <button
                  onClick={handleExportList}
                  className="flex items-center gap-1.5 px-4 py-2 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-full text-xs font-bold hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors"
                >
                  <span className="material-symbols-outlined text-sm">download</span>
                  {t('shopping.export')}
                </button>
                {canPrint() && (
                  <button
                    onClick={() => navigate(`/shopping/${activeList.id}/print`)}
                    className="flex items-center gap-1.5 px-4 py-2 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-full text-xs font-bold hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors"
                  >
                    <span className="material-symbols-outlined text-sm">print</span>
                    {t('print.printList')}
                  </button>
                )}
                <button onClick={handleDeleteList} className="flex items-center gap-1.5 px-4 py-2 text-red-500 hover:bg-red-50 rounded-full text-xs font-bold transition-colors">
                  <span className="material-symbols-outlined text-sm">delete</span>
                  {t('common.delete')}
                </button>
              </div>
            </div>

            {error && (
              <p className="no-print mb-4 px-5 py-3 bg-red-50 dark:bg-red-950/30 border border-red-100 dark:border-red-900/50 rounded-2xl text-sm font-medium text-red-600 dark:text-red-400">
                {error}
              </p>
            )}
            {updateNote && (
              <p role="status" className="no-print mb-4 px-5 py-3 bg-primary/10 rounded-2xl text-sm font-medium text-primary">{updateNote}</p>
            )}
            <h1 className="text-4xl font-black text-zinc-900 dark:text-zinc-100 tracking-tight mb-4">{activeList.name}</h1>

            <div className="flex items-center gap-4 mb-8 no-print">
              <div className="flex-1 h-2 bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-primary transition-all duration-300"
                  style={{ width: progress.total ? `${(progress.checked / progress.total) * 100}%` : '0%' }}
                />
              </div>
              <span className="text-sm font-bold text-zinc-500 dark:text-zinc-400 whitespace-nowrap">{t('shopping.checked', { checked: progress.checked, total: progress.total })}</span>
            </div>

            <div className="flex gap-2 mb-6 bg-zinc-100 dark:bg-zinc-800 p-1 rounded-xl w-max no-print">
              <button
                onClick={() => setViewMode('ingredient')}
                className={`px-5 py-2 rounded-lg text-sm font-bold transition-all ${viewMode === 'ingredient' ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-500 dark:text-zinc-400'}`}
              >
                {t('shopping.byIngredient')}
              </button>
              <button
                onClick={() => setViewMode('recipe')}
                className={`px-5 py-2 rounded-lg text-sm font-bold transition-all ${viewMode === 'recipe' ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-500 dark:text-zinc-400'}`}
              >
                {t('shopping.byRecipe')}
              </button>
            </div>

            {viewMode === 'ingredient' ? (
              <div className="space-y-4">
                {groupByAisle(activeList.items, t('shopping.otherAisle')).map(group => {
                  const remaining = group.items.filter(i => !i.isChecked).length;
                  return (
                    <div key={group.key} className="bg-white dark:bg-zinc-900 rounded-3xl shadow-[0_1px_8px_rgba(0,0,0,0.04)] border border-zinc-100 dark:border-zinc-800 overflow-hidden print-keep-together">
                      {/* The aisle header carries the category's own colour and
                          icon, so the list reads the same way the Library and
                          the ingredient cards already do. */}
                      <div className="flex items-center gap-2.5 px-6 py-3 border-b border-zinc-100 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-800/40">
                        <span
                          className="w-6 h-6 rounded-lg flex items-center justify-center text-white text-[11px] shrink-0"
                          style={{ backgroundColor: group.color || '#71717a' }}
                        >
                          <RenderFaIcon name={group.icon || 'TbCarrot'} />
                        </span>
                        <h3 className="text-[11px] font-black uppercase tracking-widest text-zinc-500 dark:text-zinc-400 flex-1 min-w-0 truncate">
                          {group.name}
                        </h3>
                        <span className="text-[11px] font-bold text-zinc-400 dark:text-zinc-500 tabular-nums shrink-0">
                          {remaining > 0 ? `${remaining}/${group.items.length}` : '✓'}
                        </span>
                      </div>
                      <div className="px-6 py-1 divide-y divide-zinc-50 dark:divide-zinc-800">
                        {group.items.map(item => (
                          <ItemRow
                            key={item.id} item={item} name={displayName(item)} quantity={formatQty(item)}
                            note={item.sourceDetails.length > 0
                              ? `${t('shopping.usedIn')} ${[...new Set(item.sourceDetails.map(s => s.recipeTitle))].join(', ')}`
                              : undefined}
                            notNeeded={!!activeList.menuId && !neededIds.has(item.ingredientId)}
                            onToggle={(checked) => handleToggleCheck(item.id, checked)}
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-5">
                {byRecipe.map(group => (
                  <div key={group.recipeId} className="bg-white dark:bg-zinc-900 rounded-3xl p-6 shadow-[0_1px_8px_rgba(0,0,0,0.04)] border border-zinc-100 dark:border-zinc-800">
                    <h3 className="font-headline font-bold text-lg mb-3">{group.recipeTitle}</h3>
                    <div className="divide-y divide-zinc-50 dark:divide-zinc-800">
                      {group.items.map(item => (
                        <ItemRow
                          key={item.id} item={item} name={displayName(item)} quantity={item.forQuantity}
                          onToggle={(checked) => handleToggleCheck(item.id, checked)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </AppLayout>
  );
}
