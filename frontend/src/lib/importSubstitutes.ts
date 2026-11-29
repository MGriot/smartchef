// ════════════════════════════════════════════════════════════════════════
// SmartChef — Import: which row an alternative ingredient stands in for
//
// The model names the row an alternative replaces ("80 ml oil" in place of
// the butter) by that row's name, never by index. This resolves the name to
// the position the row is saved at, and drops a claim it cannot trust: a
// name matching no row, the row itself, or a row that is an alternative
// itself (the editor only nests alternatives one level deep).
// ════════════════════════════════════════════════════════════════════════

import { normalizeName } from './stepRefs';

interface RowLike { name: string; substituteFor?: string | null }

export function substituteRowOf(rows: RowLike[], at: number): number | undefined {
  const wanted = normalizeName(rows[at]?.substituteFor ?? '');
  if (!wanted) return undefined;
  const target = rows.findIndex((r, n) => n !== at && normalizeName(r.name) === wanted);
  if (target < 0 || rows[target].substituteFor?.trim()) return undefined;
  return target;
}
