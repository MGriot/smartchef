// ════════════════════════════════════════════════════════════════════════
// SmartChef — Avatar presets
// Adaptive to whatever's in the folder — adding/removing a file here
// changes the preset grid with no code change needed. Mixed formats (the
// original hand-drawn SVGs alongside newer photographic JPEGs) on purpose —
// both are valid presets, not one replacing the other. Shared by Login.tsx
// (account creation) and Account.tsx (editing an existing profile) so both
// offer the same picker instead of one falling back to a bare URL input.
// ════════════════════════════════════════════════════════════════════════

const avatarModules = import.meta.glob('../assets/avatars/*.{svg,jpg,jpeg,png}', { eager: true, query: '?url', import: 'default' }) as Record<string, string>;

export const AVATAR_PRESETS = Object.keys(avatarModules)
  .sort()
  .map((path) => avatarModules[path]);

export const DEFAULT_AVATAR = AVATAR_PRESETS[0] ?? '';

/** `chef-5.jpeg` → this build's URL for it. */
const presetByFile = new Map(Object.entries(avatarModules).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]));

/** A profile stores the preset's URL, and the build puts a content hash in
 *  it: `/assets/chef-5-C7tcP2r_.jpeg`. Recompressing the pictures gave them
 *  other hashes, so every saved avatar pointed at a file that no longer
 *  existed. The name before the hash is stable: use it to find the file this
 *  build ships. Anything that is not a preset comes back unchanged.
 *
 *  Done when reading, not by rewriting the rows: devices sharing a library
 *  can run different builds, and each has its own hashes. */
export function currentAvatarUrl(value: string): string {
  const match = /^\/assets\/([\w.-]+)-[\w-]{8}(\.\w+)$/.exec(value);
  return (match && presetByFile.get(match[1] + match[2])) ?? value;
}
