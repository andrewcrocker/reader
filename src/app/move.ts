import { db, getSettings, updateSettings, type Article, type Feed, type FeedItem, type Settings } from '../db';
import { importItems, parseExport, toExportItem, type ExportItem } from '../queue/actions';
import { fromBase64Url, pipe, toBase64Url } from './share';

// Moving to a new address (SPEC §10b). Each address keeps its own storage, so the old one hands
// the library to the new one in the link it opens: `#invite=<secret>&move=<base64url(deflate-raw(JSON))>`.
// Nothing goes to a server; the fragment never leaves the browser.

/** Settings that follow you to the new address. Device things (engine, voice download, storage) don't. */
const CARRIED = ['voice', 'voiceQuality', 'speed', 'skipSeconds', 'autoAdvance', 'chimes', 'keepPlayed', 'lyricsOn', 'shareName', 'feedSort', 'feedShow', 'defaultView', 'savedShow'] as const;

/** Links past this may not open everywhere: long pasted texts and PDFs stay behind first. */
export const MOVE_LINK_LIMIT = 500_000;

type MoveArticle = ExportItem & { id: string };

export interface MoveData {
  app: 'read-aloud';
  kind: 'move';
  version: 1;
  articles: MoveArticle[];
  feeds: Feed[];
  feedItems: FeedItem[];
  settings: Partial<Settings>;
  /** How many articles were too long to fit and stayed behind. */
  left: number;
}

export function buildMove(articles: Article[], feeds: Feed[], feedItems: FeedItem[], settings: Settings): MoveData {
  const carried: Partial<Settings> = {};
  for (const k of CARRIED) if (settings[k] !== undefined) (carried as Record<string, unknown>)[k] = settings[k];
  return {
    app: 'read-aloud',
    kind: 'move',
    version: 1,
    articles: articles.flatMap((a) => {
      const x = toExportItem(a);
      return x ? [{ ...x, id: a.id }] : [];
    }),
    // The blog's picture and last check are looked up again at the new address.
    feeds: feeds.map(({ artKey: _a, lastCheckedAt: _c, lastError: _e, ...f }) => f),
    feedItems,
    settings: carried,
    left: 0,
  };
}

const encode = async (data: MoveData) => toBase64Url(await pipe(new TextEncoder().encode(JSON.stringify(data)), new CompressionStream('deflate-raw')));

/** The `move=` value. If it's over `limit`, the longest texts are left out, one at a time, until it fits. */
export async function encodeMove(data: MoveData, limit = MOVE_LINK_LIMIT): Promise<{ encoded: string; data: MoveData }> {
  let d = data;
  let encoded = await encode(d);
  const texts = d.articles.filter((a) => a.source === 'text').sort((a, b) => b.text!.length - a.text!.length);
  for (const t of texts) {
    if (encoded.length <= limit) break;
    const articles = d.articles.filter((a) => a !== t);
    d = { ...d, articles, feedItems: d.feedItems.map((i) => (i.articleId === t.id ? { ...i, articleId: undefined } : i)), left: d.left + 1 };
    encoded = await encode(d);
  }
  return { encoded, data: d };
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object';
const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0;

/** The library in a `#move=` value, or null if it's damaged or isn't one. Drops rows that don't look right. */
export async function decodeMove(encoded: string): Promise<MoveData | null> {
  try {
    const json = new TextDecoder().decode(await pipe(fromBase64Url(encoded), new DecompressionStream('deflate-raw')));
    const d = JSON.parse(json) as Partial<MoveData>;
    if (d?.app !== 'read-aloud' || d.kind !== 'move' || !Array.isArray(d.articles)) return null;
    const articles = (parseExport(JSON.stringify({ app: 'read-aloud', articles: d.articles })) as MoveArticle[]).filter((a) => str(a.id));
    const feeds = (Array.isArray(d.feeds) ? d.feeds : []).filter((f): f is Feed => isObj(f) && str(f.id) && str(f.feedUrl) && typeof f.title === 'string');
    const feedIds = new Set(feeds.map((f) => f.id));
    const feedItems = (Array.isArray(d.feedItems) ? d.feedItems : []).filter(
      (i): i is FeedItem => isObj(i) && str(i.id) && feedIds.has(i.feedId as string) && str(i.link) && typeof i.title === 'string',
    );
    const settings: Partial<Settings> = {};
    if (isObj(d.settings)) for (const k of CARRIED) if (d.settings[k] !== undefined) (settings as Record<string, unknown>)[k] = d.settings[k];
    return { app: 'read-aloud', kind: 'move', version: 1, articles, feeds, feedItems, settings, left: typeof d.left === 'number' ? d.left : 0 };
  } catch {
    return null;
  }
}

/**
 * Which blogs and posts to add, given what's already here. A blog already subscribed to is kept as
 * it is. A post that was added to the queue points at the article it became here, if that came too.
 */
export function planFeeds(data: MoveData, existingFeedUrls: Set<string>, articleIdFor: Map<string, string>): { feeds: Feed[]; feedItems: FeedItem[] } {
  const feeds = data.feeds.filter((f) => !existingFeedUrls.has(f.feedUrl));
  const ids = new Set(feeds.map((f) => f.id));
  const feedItems = data.feedItems
    .filter((i) => ids.has(i.feedId))
    .map(({ articleId, ...i }) => {
      const now = articleId ? articleIdFor.get(articleId) : undefined;
      return now ? { ...i, articleId: now } : i;
    });
  return { feeds, feedItems };
}

/** Adds a moved library to this address. Returns what arrived, for the snackbar. */
export async function applyMove(data: MoveData): Promise<{ articles: number; feeds: number; left: number }> {
  await updateSettings(data.settings);
  const added = await importItems(data.articles);
  const articleIdFor = new Map<string, string>();
  for (const [i, id] of added) articleIdFor.set(data.articles[i].id, id);
  const existing = new Set((await db.feeds.toArray()).map((f) => f.feedUrl));
  const { feeds, feedItems } = planFeeds(data, existing, articleIdFor);
  await db.transaction('rw', db.feeds, db.feedItems, async () => {
    await db.feeds.bulkPut(feeds);
    await db.feedItems.bulkPut(feedItems);
  });
  return { articles: added.size, feeds: feeds.length, left: data.left };
}

export function moveSnack(r: { articles: number; feeds: number; left: number }): string {
  const parts = [r.articles && `${r.articles} article${r.articles === 1 ? '' : 's'}`, r.feeds && `${r.feeds} blog${r.feeds === 1 ? '' : 's'}`].filter(Boolean);
  const moved = parts.length ? `Moved ${parts.join(' and ')} here.` : 'Your library is here.';
  return r.left ? `${moved} ${r.left} long text${r.left === 1 ? ' was' : 's were'} too big to move: export ${r.left === 1 ? 'it' : 'them'} from the old address.` : moved;
}

// ---- The old address ----

/** Where Reader lives now, if this address is one it moved from (`VITE_MOVED_FROM`). */
export function movedTo(host = location.hostname): string | null {
  const from = (import.meta.env.VITE_MOVED_FROM ?? '').split(',').map((h: string) => h.trim()).filter(Boolean);
  const to = import.meta.env.VITE_SITE_URL;
  if (!to || !from.includes(host)) return null;
  try {
    return new URL(to).hostname === host ? null : new URL(to).origin;
  } catch {
    return null;
  }
}

/** Whether this address holds anything worth moving. */
export async function hasLibrary(): Promise<boolean> {
  const [articles, feeds] = await Promise.all([db.articles.filter((a) => !a.deletedAt).count(), db.feeds.count()]);
  return articles + feeds > 0;
}

/** The link that opens the new address with this library and invite. */
export async function moveLink(to: string): Promise<{ url: string; data: MoveData }> {
  const [articles, feeds, feedItems, settings] = await Promise.all([db.articles.orderBy('queueOrder').toArray(), db.feeds.toArray(), db.feedItems.toArray(), getSettings()]);
  const { encoded, data } = await encodeMove(buildMove(articles, feeds, feedItems, settings));
  const invite = settings.proxySecret ? `invite=${encodeURIComponent(settings.proxySecret)}&` : '';
  return { url: `${to}/#${invite}move=${encoded}`, data };
}
