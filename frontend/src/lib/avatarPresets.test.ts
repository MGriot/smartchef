import { describe, it, expect } from 'vitest';
import { AVATAR_PRESETS, currentAvatarUrl } from './avatarPresets';

const chef = (n: number) => AVATAR_PRESETS.find((url) => url.includes(`chef-${n}`) && url.includes('.jpeg'))!;

describe('currentAvatarUrl', () => {
  it('finds the picture behind the name an earlier build gave it', () => {
    expect(chef(5)).toBeTruthy();
    expect(currentAvatarUrl('/assets/chef-5-C7tcP2r_.jpeg')).toBe(chef(5));
    expect(currentAvatarUrl('/assets/chef-1-DxZema9h.jpeg')).toBe(chef(1));
  });

  it('copes with a hash that has a dash in it', () => {
    expect(currentAvatarUrl('/assets/chef-8-CC-7Ra-7.jpeg')).toBe(chef(8));
  });

  it('leaves everything that is not a preset alone', () => {
    for (const value of ['images/ab12.webp', 'https://example.com/assets/chef-5-C7tcP2r_.jpeg', '/assets/other-C7tcP2r_.jpeg', 'data:image/svg+xml,%3csvg%3e', chef(5)]) {
      expect(currentAvatarUrl(value)).toBe(value);
    }
  });
});
