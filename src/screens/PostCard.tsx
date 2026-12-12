import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useAppData } from '../app/data';
import { back, getUi, showSnack } from '../app/ui';
import type { Feed, FeedItem } from '../db';
import { shortDate } from '../feeds/format';
import { listPosts, nextPost, type PostShow } from '../feeds/list';
import { loadPreview, postLink, type Preview } from '../feeds/preview';
import { addFeedItem, dismissFeedItem } from '../feeds/store';
import { Icon } from '../ui/Icon';
import { Snackbar } from '../ui/Snackbar';

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** How far a card must travel (a share of its width), or how fast (px per ms), to count as a swipe. */
const DISTANCE = 0.28;
const SPEED = 0.6;
const FLY_MS = 220;

type Choice = 'add' | 'skip';

/**
 * A post's preview card (SPEC §4c "Preview", DESIGN §11a): the post's text in a big card over its
 * blog. Swipe right (or the Add button, or →) puts it in the queue; swipe left (Never mind, or ←)
 * greys it out in the list. Either way the next post down that hasn't been dealt with comes up,
 * and after the last one the card closes. Closing goes through history, like a sheet.
 */
export function PostCard({ itemId: firstId }: { itemId: string }) {
  const { feeds, feedItems, articles, settings, online } = useAppData();
  const [itemId, setItemId] = useState(firstId);
  const item = feedItems.find((i) => i.id === itemId);
  const feed = feeds.find((f) => f.id === item?.feedId);
  const show: PostShow = settings.feedShow ?? 'unplayed';
  const { posts } = useMemo(() => (item ? listPosts(item.feedId, feedItems, articles, show) : { posts: [] }), [item?.feedId, feedItems, articles, show]);
  const added = !!posts.find((p) => p.item.id === itemId)?.state.added;

  // Trimmed from its feed, or the blog deleted, while open: nothing left to show.
  useEffect(() => {
    if (!item && getUi().sheet?.kind === 'post') back();
  }, [item]);

  const [dx, setDx] = useState(0);
  const [flying, setFlying] = useState<Choice | null>(null);
  const card = useRef<HTMLElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; t: number; horizontal: boolean | null; lastX: number; lastT: number } | null>(null);

  const choose = (choice: Choice) => {
    if (!item || flying) return;
    const after = nextPost(posts, item.id);
    const commit = () => {
      if (choice === 'add') {
        addFeedItem(item)
          .then(({ existed }) => showSnack({ text: existed ? 'Already in your queue' : 'Saved to your queue' }))
          .catch(() => showSnack({ text: 'Couldn’t add that post. Try again.' }));
      } else {
        void dismissFeedItem(item.id);
      }
      setFlying(null);
      setDx(0);
      if (after) setItemId(after.item.id);
      else back();
    };
    if (reducedMotion()) return commit();
    setFlying(choice);
    setDx((choice === 'add' ? 1 : -1) * window.innerWidth * 1.2);
    setTimeout(commit, FLY_MS);
  };

  // Focus starts on each new card, so a screen reader lands in it.
  useEffect(() => card.current?.focus(), [item?.id]);

  // Keys: ← never mind, → add, Escape closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') back();
      else if (e.key === 'ArrowRight') choose('add');
      else if (e.key === 'ArrowLeft') choose('skip');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // The card follows a sideways drag. Up and down is left to the browser (`touch-action: pan-y`), so the text scrolls.
  const onDown = (e: ReactPointerEvent) => {
    if (flying || (e.pointerType === 'mouse' && e.button !== 0)) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, horizontal: null, lastX: e.clientX, lastT: e.timeStamp };
  };
  const onMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const mx = e.clientX - d.x;
    const my = e.clientY - d.y;
    if (d.horizontal === null && Math.hypot(mx, my) > 8) {
      d.horizontal = Math.abs(mx) > Math.abs(my);
      if (d.horizontal) card.current?.setPointerCapture(e.pointerId);
    }
    if (!d.horizontal) return;
    d.lastX = e.clientX;
    d.lastT = e.timeStamp;
    setDx(mx);
  };
  const onUp = (e: ReactPointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.id !== e.pointerId || !d.horizontal) return;
    const mx = e.clientX - d.x;
    const width = card.current?.offsetWidth ?? window.innerWidth;
    const speed = mx / Math.max(1, e.timeStamp - d.t);
    if (Math.abs(mx) > width * DISTANCE || (Math.abs(speed) > SPEED && Math.abs(mx) > 40)) choose(mx > 0 ? 'add' : 'skip');
    else setDx(0);
  };
  const onCancel = () => {
    drag.current = null;
    setDx(0);
  };

  if (!item) return null;
  const width = card.current?.offsetWidth || 360;
  const lean = Math.max(-1, Math.min(1, dx / (width * DISTANCE)));

  return (
    <>
      <div className="scrim" onClick={back} aria-hidden="true" />
      <div className="post-card-wrap">
        <section
          key={item.id}
          ref={card}
          className="post-card"
          role="dialog"
          aria-modal="true"
          aria-label={`Preview: ${item.title}`}
          aria-describedby="post-card-hint"
          tabIndex={-1}
          style={{
            transform: dx ? `translateX(${dx}px) rotate(${dx / 24}deg)` : undefined,
            transition: drag.current?.horizontal ? 'none' : `transform ${FLY_MS}ms var(--ease)`,
          }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onCancel}
        >
          <span className="post-card-stamp add" style={{ opacity: Math.max(0, lean) }} aria-hidden="true">
            Add to queue
          </span>
          <span className="post-card-stamp skip" style={{ opacity: Math.max(0, -lean) }} aria-hidden="true">
            Never mind
          </span>
          <header className="post-card-head">
            <p className="post-card-blog">{[feed?.title, shortDate(item.publishedAt ?? item.firstSeenAt)].filter(Boolean).join(' · ')}</p>
            <h2 className="post-card-title">{item.title}</h2>
          </header>
          <PreviewText item={item} url={postLink(item, feed)} online={online} />
        </section>
        <p id="post-card-hint" className="sr-only">
          Swipe right or press the right arrow to add it to your queue. Swipe left or press the left arrow for never mind.
        </p>
        <div className="post-card-snack">
          <Snackbar />
        </div>
        <div className="post-card-actions">
          <button className="btn outline" onClick={() => choose('skip')}>
            <Icon name="close" size={20} />
            Never mind
          </button>
          <button className="btn primary" onClick={() => choose('add')}>
            <Icon name={added ? 'check' : 'add'} size={20} stroke={2} />
            {added ? 'In your queue' : 'Add to queue'}
          </button>
        </div>
      </div>
      <Prefetch posts={posts} itemId={item.id} feeds={feeds} online={online} />
    </>
  );
}

/** The text, read the way Add would read it. While it loads, a few grey lines; if it can't be read, why, and a link to the page. */
function PreviewText({ item, url, online }: { item: FeedItem; url: string; online: boolean }) {
  const [state, setState] = useState<{ url: string; preview?: Preview; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!online) return;
    let live = true;
    loadPreview(url)
      .then((preview) => live && setState({ url, preview }))
      .catch((e: unknown) => live && setState({ url, error: e instanceof Error ? e.message : 'Couldn’t load this post.' }));
    return () => {
      live = false;
    };
  }, [url, online, attempt]);

  const mine = state?.url === url ? state : null;
  if (!mine && !online) return <PreviewNote text="You’re offline. The preview needs a connection." url={url} />;
  if (!mine) {
    return (
      <div className="post-card-body loading" aria-busy="true" aria-label="Loading the post">
        {[92, 100, 84, 96, 70].map((w, i) => (
          <span key={i} className="post-card-line" style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  }
  if (mine.error) return <PreviewNote text={mine.error} url={url} retry={() => (setState(null), setAttempt((n) => n + 1))} />;
  const { blocks, byline, partial } = mine.preview!;
  return (
    <div className="post-card-body" tabIndex={0} aria-label={`Text of ${item.title}`}>
      {byline && <p className="post-card-byline">{byline}</p>}
      {partial && <p className="post-card-partial">This may be only part of the post.</p>}
      {blocks.map((b, i) => (b.kind === 'heading' ? <h3 key={i}>{b.text}</h3> : <p key={i}>{b.text}</p>))}
    </div>
  );
}

function PreviewNote({ text, url, retry }: { text: string; url: string; retry?: () => void }) {
  return (
    <div className="post-card-body note">
      <p>{text}</p>
      <div className="post-card-note-actions">
        {retry && (
          <button className="text-btn" onClick={retry}>
            Try again
          </button>
        )}
        <a className="text-btn" href={url} target="_blank" rel="noreferrer">
          Open the post
        </a>
      </div>
    </div>
  );
}

/** Starts reading the next post while this one is up, so a swipe lands on text rather than a wait. */
function Prefetch({ posts, itemId, feeds, online }: { posts: ReturnType<typeof listPosts>['posts']; itemId: string; feeds: Feed[]; online: boolean }) {
  const next = nextPost(posts, itemId)?.item;
  const url = next ? postLink(next, feeds.find((f) => f.id === next.feedId)) : undefined;
  useEffect(() => {
    if (!url || !online) return;
    // A beat later, so the card on screen gets the connection first.
    const t = setTimeout(() => void loadPreview(url).catch(() => {}), 600);
    return () => clearTimeout(t);
  }, [url, online]);
  return null;
}
