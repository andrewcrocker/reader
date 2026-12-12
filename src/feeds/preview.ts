import { getSettings, type Feed, type FeedItem } from '../db';
import { loadArticle } from '../pipeline/extract';
import { htmlToBlocks, type Block } from '../pipeline/textprep';
import { rebaseLink } from './diff';

// The text on a post's preview card (SPEC §4c "Preview"): the page fetched and read the way Add
// would read it, but nothing is saved. Kept in memory for this visit only, so going back to a card
// or swiping through a blog doesn't fetch the same page twice.

export interface Preview {
  blocks: Block[];
  byline?: string;
  partial: boolean;
}

const cache = new Map<string, Promise<Preview>>();
const MAX_CACHED = 30;

/** Where a post is read from: its link moved onto the blog's `linkBase`, as Add does. */
export const postLink = (item: Pick<FeedItem, 'link'>, feed: Pick<Feed, 'linkBase'> | undefined) => rebaseLink(item.link, feed?.linkBase);

/** The post's text, as headings and paragraphs. A failure isn't kept, so opening the card again retries. */
export function loadPreview(url: string, load: typeof fetchPreview = fetchPreview): Promise<Preview> {
  const hit = cache.get(url);
  if (hit) return hit;
  const p = load(url);
  cache.set(url, p);
  p.catch(() => cache.get(url) === p && cache.delete(url));
  // Oldest out first: a Map keeps insertion order.
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return p;
}

async function fetchPreview(url: string): Promise<Preview> {
  const ex = await loadArticle(url, await getSettings());
  const blocks = (ex.blocks ?? htmlToBlocks(ex.contentHtml)).filter((b) => b.kind !== 'intro');
  return { blocks, byline: ex.byline, partial: ex.quality === 'partial' };
}

/** For tests. */
export const clearPreviews = () => cache.clear();
