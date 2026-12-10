import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {}, getSettings: vi.fn(), updateSettings: vi.fn(), firstQueueOrder: vi.fn(), nextQueueOrder: vi.fn() }));
vi.mock('../audio/storage', () => ({ deleteAudio: vi.fn() }));
vi.mock('../pipeline/runner', () => ({ kick: vi.fn() }));

const { buildMove, decodeMove, encodeMove, moveSnack, movedTo, planFeeds } = await import('./move');
import type { Article, Feed, FeedItem, Settings } from '../db';

const url: Article = { id: 'a', source: 'url', url: 'https://x.com/a', title: 'A', savedAt: 1, status: 'ready', sentences: [], positionSec: 12, queueOrder: 2, lovedAt: 9 };
const text: Article = { id: 'b', source: 'text', url: '', pastedText: 'Hello there. '.repeat(50), title: 'B', savedAt: 2, status: 'ready', sentences: [], positionSec: 0, queueOrder: 1 };
const feed: Feed = { id: 'f', feedUrl: 'https://blog.com/feed', title: 'Blog', addedAt: 1, artKey: 'feed:f', lastCheckedAt: 5, lastError: 'x' };
const post: FeedItem = { id: 'p', feedId: 'f', link: 'https://blog.com/1', title: 'One', firstSeenAt: 1, seenAt: null, articleId: 'a' };
const settings = { id: 'app', proxyUrl: '/api', proxySecret: 's3cret', voice: 'bm_george', speed: 1.4, chimes: true, onboarded: true, persistRequested: true } as Settings;

describe('moving a library', () => {
  it('round-trips articles, blogs, posts and the settings that travel', async () => {
    const { encoded } = await encodeMove(buildMove([url, text, { ...url, id: 'gone', deletedAt: 3 }], [feed], [post], settings));
    const d = (await decodeMove(encoded))!;
    expect(d.articles.map((a) => [a.id, a.source, a.positionSec, a.lovedAt])).toEqual([
      ['a', 'url', 12, 9],
      ['b', 'text', 0, undefined],
    ]);
    expect(d.feeds).toEqual([{ id: 'f', feedUrl: 'https://blog.com/feed', title: 'Blog', addedAt: 1 }]);
    expect(d.feedItems).toEqual([post]);
    expect(d.settings).toMatchObject({ voice: 'bm_george', speed: 1.4 });
    // The invite travels on its own in the link; device state doesn't travel at all.
    expect(d.settings).not.toHaveProperty('proxySecret');
    expect(d.settings).not.toHaveProperty('onboarded');
    expect(d.settings).not.toHaveProperty('proxyUrl');
    expect(d.left).toBe(0);
  });

  it('leaves the longest texts behind when the link would be too long', async () => {
    const big = { ...text, id: 'c', pastedText: Array.from({ length: 4000 }, (_, i) => `Sentence ${i * 7919} here.`).join(' ') };
    const all = buildMove([url, text, big], [feed], [{ ...post, articleId: 'c' }], settings);
    const full = await encodeMove(all, Infinity);
    const { encoded, data } = await encodeMove(all, full.encoded.length - 1);
    expect(encoded.length).toBeLessThan(full.encoded.length);
    expect(data.articles.map((a) => a.id)).toEqual(['a', 'b']);
    expect(data.left).toBe(1);
    expect(data.feedItems[0].articleId).toBeUndefined();
  });

  it('rejects links that are damaged or not a move, and drops bad rows', async () => {
    expect(await decodeMove('nope')).toBeNull();
    const { encoded } = await encodeMove({
      ...buildMove([url], [feed], [post], settings),
      feeds: [feed, { id: 'z' } as Feed],
      feedItems: [post, { ...post, id: 'q', feedId: 'z' }],
      settings: { voice: 'bm_george', proxyUrl: 'https://evil.example' } as never,
    });
    const d = (await decodeMove(encoded))!;
    expect(d.feeds.map((f) => f.id)).toEqual(['f']);
    expect(d.feedItems.map((i) => i.id)).toEqual(['p']);
    expect(d.settings).toEqual({ voice: 'bm_george' });
  });

  it('keeps blogs already here and points posts at their new articles', () => {
    const d = buildMove([url], [feed, { ...feed, id: 'g', feedUrl: 'https://other.com/feed' }], [post, { ...post, id: 'p2', articleId: 'missing' }, { ...post, id: 'p3', feedId: 'g', articleId: undefined }], settings);
    const plan = planFeeds(d, new Set(['https://other.com/feed']), new Map([['a', 'new-a']]));
    expect(plan.feeds.map((f) => f.id)).toEqual(['f']);
    expect(plan.feedItems).toEqual([
      { ...post, articleId: 'new-a' },
      { id: 'p2', feedId: 'f', link: post.link, title: post.title, firstSeenAt: 1, seenAt: null },
    ]);
  });

  it('says what arrived', () => {
    expect(moveSnack({ articles: 1, feeds: 2, left: 0 })).toBe('Moved 1 article and 2 blogs here.');
    expect(moveSnack({ articles: 0, feeds: 0, left: 0 })).toBe('Your library is here.');
    expect(moveSnack({ articles: 3, feeds: 0, left: 2 })).toMatch(/^Moved 3 articles here\. 2 long texts were too big/);
  });
});

describe('movedTo', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('names the new address only on an old one', () => {
    vi.stubEnv('VITE_SITE_URL', 'https://reader.example.com');
    vi.stubEnv('VITE_MOVED_FROM', 'old.example, older.example');
    expect(movedTo('old.example')).toBe('https://reader.example.com');
    expect(movedTo('older.example')).toBe('https://reader.example.com');
    expect(movedTo('reader.example.com')).toBeNull();
    expect(movedTo('localhost')).toBeNull();
    vi.stubEnv('VITE_MOVED_FROM', 'reader.example.com');
    expect(movedTo('reader.example.com')).toBeNull();
  });
});
