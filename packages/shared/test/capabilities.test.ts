import { describe, expect, it } from 'vitest';
import { type Actor, can, canOnPost, ROLE_CAPS } from '../src/auth';

const a = (role: Actor['role'], userId = 1, isSuperadmin = false): Actor => ({ userId, role, isSuperadmin });
const post = (authorId: number, status = 'draft', type = 'post') => ({ authorId, status, type });

describe('capabilities', () => {
  it('roles are strictly nested', () => {
    const order = ['contributor', 'author', 'editor', 'admin'] as const;
    for (let i = 1; i < order.length; i++) {
      for (const cap of ROLE_CAPS[order[i - 1]!])
        expect(ROLE_CAPS[order[i]!].has(cap), `${order[i]} ⊇ ${cap}`).toBe(true);
    }
  });

  it('network.manage is superadmin-only; non-members have nothing', () => {
    expect(can(a('admin'), 'network.manage')).toBe(false);
    expect(can(a(null, 1, true), 'network.manage')).toBe(true);
    expect(can(a(null), 'posts.edit_own')).toBe(false);
  });

  it.each([
    // role, action, own?, status, type, expected
    ['contributor', 'edit', true, 'draft', 'post', true],
    ['contributor', 'edit', true, 'published', 'post', false],
    ['contributor', 'publish', true, 'draft', 'post', false],
    ['contributor', 'edit', false, 'draft', 'post', false],
    ['contributor', 'edit', true, 'draft', 'page', false],
    ['author', 'edit', true, 'published', 'post', true],
    ['author', 'publish', true, 'draft', 'post', true],
    ['author', 'edit', false, 'draft', 'post', false],
    ['author', 'delete', true, 'published', 'post', true],
    ['editor', 'edit', false, 'published', 'post', true],
    ['editor', 'publish', false, 'draft', 'post', true],
    ['editor', 'delete', false, 'draft', 'page', true],
  ] as const)('%s %s (own=%s, %s %s) → %s', (role, action, own, status, type, expected) => {
    expect(canOnPost(a(role, 1), action, post(own ? 1 : 2, status, type))).toBe(expected);
  });
});
