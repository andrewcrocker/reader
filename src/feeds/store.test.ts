import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedItem } from '../db';

// Just enough of Dexie's `feedItems` table, and the queue's soft delete, for Remove.
const fake = vi.hoisted(() => {
  const items = new Map<string, object>();
  const deleted = new Set<string>();
  const db = {
    feedItems: {
      get: async (id: string) => (items.has(id) ? { ...items.get(id)! } : undefined),
      update: async (id: string, patch: Record<string, unknown>) => (items.has(id) ? (Object.assign(items.get(id) as object, patch), 1) : 0),
    },
  };
  const softDelete = vi.fn(async (ids: string[]) => {
    ids.forEach((id) => deleted.add(id));
    return async () => ids.forEach((id) => deleted.delete(id));
  });
  return { db, items, deleted, softDelete };
});

vi.mock('../db', () => ({ db: fake.db, getSettings: vi.fn() }));
vi.mock('../queue/actions', () => ({ softDelete: fake.softDelete }));
vi.mock('../pipeline/runner', () => ({ addUrl: vi.fn() }));

const { removeFeedItem } = await import('./store');

const post = (extra: Partial<FeedItem> = {}): FeedItem => ({ id: 'p', feedId: 'f', link: 'https://x.example/p', title: 'P', firstSeenAt: 1, seenAt: null, ...extra });

describe('removeFeedItem', () => {
  beforeEach(() => {
    fake.softDelete.mockClear();
    fake.items.clear();
    fake.deleted.clear();
  });

  it('deletes the article and leaves the post skipped, not played', async () => {
    fake.items.set('p', post({ articleId: 'a' }));
    const r = await removeFeedItem('p');
    expect(r?.articleId).toBe('a');
    expect(fake.deleted.has('a')).toBe(true);
    const item = fake.items.get('p') as FeedItem;
    expect(item.articleId).toBeUndefined();
    expect(item.dismissedAt).toEqual(expect.any(Number));
    expect(item.seenAt).toEqual(expect.any(Number));
  });

  it('undo brings the article back and puts the post back as it was', async () => {
    fake.items.set('p', post({ articleId: 'a', seenAt: 5 }));
    const r = await removeFeedItem('p');
    await r!.undo();
    expect(fake.deleted.has('a')).toBe(false);
    expect(fake.items.get('p')).toMatchObject({ articleId: 'a', dismissedAt: undefined, seenAt: 5 });
  });

  it('does nothing for a post that was never added', async () => {
    fake.items.set('p', post());
    expect(await removeFeedItem('p')).toBeNull();
    expect(fake.softDelete).not.toHaveBeenCalled();
    expect((fake.items.get('p') as FeedItem).dismissedAt).toBeUndefined();
  });
});
