import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useAppData } from '../app/data';
import { back, getUi, showSnack } from '../app/ui';
import type { FeedItem } from '../db';
import { shortDate } from '../feeds/format';
import { listPosts, type PostShow } from '../feeds/list';
import { loadPreview, postLink, type Preview } from '../feeds/preview';
import { addFeedItem, dismissFeedItem, removeFeedItem } from '../feeds/store';
import { purgeDeleted } from '../queue/actions';
import { Icon } from '../ui/Icon';
import { dismisses, glideMs, lockAxis, rubber, settle, velocity, type Axis } from './carousel';

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const GAP = 12;
const MAX_CARD = 560;
const FLY_MS = 240;
const CLOSE_MS = 260;
/** Lands with a little momentum left in it. */
const GLIDE = 'cubic-bezier(0.15, 0.85, 0.25, 1)';
/** Springs back with a touch of overshoot. */
const SPRING = 'cubic-bezier(0.3, 1.3, 0.5, 1)';

type Gesture = { x: number; y: number; lock: Axis | null; atTop: boolean; atBottom: boolean; xs: { v: number; t: number }[]; ys: { v: number; t: number }[] };

/**
 * A blog's posts as a carousel of preview cards (SPEC §4c "Preview", DESIGN §11a), opened on the post
 * that was tapped. Swiping sideways moves between posts and decides nothing. Swiping up or down
 * closes it. The two buttons decide: Add to queue flies the card off to the right, Never mind to the
 * left, and then the carousel closes. Closing goes through history, like a sheet.
 */
export function PostCard({ itemId: firstId }: { itemId: string }) {
  const { feeds, feedItems, articles, settings, online } = useAppData();
  const [feedId] = useState(() => feedItems.find((i) => i.id === firstId)?.feedId);
  const [currentId, setCurrentId] = useState(firstId);
  const show: PostShow = settings.feedShow ?? 'unplayed';
  const { posts } = useMemo(() => (feedId ? listPosts(feedId, feedItems, articles, show) : { posts: [] }), [feedId, feedItems, articles, show]);
  const feed = feeds.find((f) => f.id === feedId);
  const index = posts.findIndex((p) => p.item.id === currentId);
  const current = posts[index];

  const [width, setWidth] = useState(() => window.innerWidth);
  const card = Math.min(MAX_CARD, width - 40);
  const step = card + GAP;

  const [dx, setDx] = useState(0);
  const [dy, setDy] = useState(0);
  const [slide, setSlide] = useState('none');
  const [lift, setLift] = useState('none');
  const [flying, setFlying] = useState(0);
  const [closing, setClosing] = useState(false);
  const busy = useRef(false);
  const left = useRef(false);
  const gesture = useRef<Gesture | null>(null);
  const draggedAt = useRef(0);
  const deck = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);

  /** Closes once, and only if the carousel is still the top of history (the back gesture may have closed it already). */
  const leave = () => {
    if (left.current || getUi().sheet?.kind !== 'post') return;
    left.current = true;
    back();
  };

  // The post went (trimmed from its feed, or the blog deleted) while open: nothing left to show.
  const gone = !current;
  useEffect(() => {
    if (gone) leave();
  }, [gone]);

  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    deck.current?.focus();
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /** Glides to card `to` from where the drag let go (`from`), or springs back if it's the same card. */
  const goTo = (to: number, from = 0, v = 0) => {
    if (busy.current) return;
    const dir = to - index;
    if (reducedMotion()) {
      setDx(0);
      if (dir) setCurrentId(posts[to].item.id);
      return;
    }
    const target = -dir * step;
    const ms = dir ? glideMs(target - from, v) : 320;
    busy.current = true;
    setSlide(`transform ${ms}ms ${dir ? GLIDE : SPRING}`);
    setDx(target);
    setTimeout(() => {
      // The cards are placed around the new current one and the track goes back to 0 in the same render, so nothing jumps.
      setSlide('none');
      setDx(0);
      if (dir) setCurrentId(posts[to].item.id);
      busy.current = false;
    }, ms);
  };

  /** Slides the whole carousel off the top or bottom, then closes. */
  const close = (dir: 1 | -1 = 1) => {
    if (closing) return;
    setClosing(true);
    if (reducedMotion()) return leave();
    busy.current = true;
    setLift(`transform ${CLOSE_MS}ms cubic-bezier(0.4, 0, 1, 1)`);
    setDy(dir * window.innerHeight);
    setTimeout(leave, CLOSE_MS);
  };

  /**
   * The buttons. The choice is made at once; the card flies off its way and the carousel closes.
   * The left button is Never mind for a post that isn't added, and Remove (out of the queue, with Undo) for one that is.
   */
  const choose = (choice: 'add' | 'skip') => {
    if (!current || closing || busy.current) return;
    if (choice === 'add') {
      addFeedItem(current.item)
        .then(({ existed }) => showSnack({ text: existed ? 'Already in your queue' : 'Saved to your queue' }))
        .catch(() => showSnack({ text: 'Couldn’t add that post. Try again.' }));
    } else if (current.state.added) {
      void removeFeedItem(current.item.id).then(
        (r) => r && showSnack({ text: 'Removed from your queue', actions: [{ label: 'Undo', run: r.undo }], onDone: () => void purgeDeleted([r.articleId]) }),
      );
    } else {
      void dismissFeedItem(current.item.id);
    }
    setClosing(true);
    if (reducedMotion()) return leave();
    busy.current = true;
    setFlying(choice === 'add' ? 1 : -1);
    setTimeout(leave, FLY_MS);
  };

  // Keys: ← and → move between posts, Escape closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(1);
      else if (e.key === 'ArrowRight') goTo(Math.min(posts.length - 1, index + 1));
      else if (e.key === 'ArrowLeft') goTo(Math.max(0, index - 1));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // ---- Dragging: the same rules for a finger (touch events, so a drag can stop the text scrolling) and a mouse ----

  const start = (x: number, y: number, target: EventTarget | null) => {
    if (busy.current || closing) return;
    const text = (target as Element | null)?.closest?.('.post-card-body');
    gesture.current = {
      x,
      y,
      lock: null,
      atTop: !text || text.scrollTop <= 0,
      atBottom: !text || text.scrollTop + text.clientHeight >= text.scrollHeight - 1,
      xs: [],
      ys: [],
    };
  };

  /** True when the drag is the carousel's, so the browser shouldn't scroll. */
  const move = (x: number, y: number, t: number): boolean => {
    const g = gesture.current;
    if (!g) return false;
    const mx = x - g.x;
    const my = y - g.y;
    // Decided early, before the browser commits to scrolling the text.
    if (!g.lock) {
      if (Math.hypot(mx, my) < 4) return false;
      g.lock = lockAxis(mx, my, g.atTop, g.atBottom);
    }
    if (g.lock === 'scroll') return false;
    g.xs = [...g.xs.slice(-8), { v: mx, t }];
    g.ys = [...g.ys.slice(-8), { v: my, t }];
    if (g.lock === 'x') setDx(rubber(mx, index, posts.length));
    else setDy(my);
    return true;
  };

  const end = (x: number, y: number) => {
    const g = gesture.current;
    gesture.current = null;
    if (!g?.lock || g.lock === 'scroll') return;
    draggedAt.current = Date.now();
    if (g.lock === 'x') {
      const from = rubber(x - g.x, index, posts.length);
      goTo(settle({ dx: from, v: velocity(g.xs), step, index, count: posts.length }), from, velocity(g.xs));
    } else {
      const my = y - g.y;
      if (dismisses(my, velocity(g.ys))) close(my > 0 ? 1 : -1);
      else {
        setLift(`transform 320ms ${SPRING}`);
        setDy(0);
      }
    }
  };

  // The latest handlers, for listeners added once.
  const handlers = useRef({ start, move, end });
  handlers.current = { start, move, end };

  // Touch: `touchmove` has to be non-passive to stop the text scrolling once a drag is the carousel's.
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    let last = { x: 0, y: 0 };
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return void (gesture.current = null);
      const t = e.touches[0];
      last = { x: t.clientX, y: t.clientY };
      setSlide('none');
      setLift('none');
      handlers.current.start(t.clientX, t.clientY, e.target);
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      last = { x: t.clientX, y: t.clientY };
      if (handlers.current.move(t.clientX, t.clientY, e.timeStamp) && e.cancelable) e.preventDefault();
    };
    const onEnd = () => handlers.current.end(last.x, last.y);
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onEnd);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [gone]);

  // Mouse and pen: pointer events. Touch is handled above.
  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    setSlide('none');
    setLift('none');
    start(e.clientX, e.clientY, e.target);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (e.pointerType === 'touch' || !gesture.current) return;
    const wasLocked = !!gesture.current.lock;
    if (move(e.clientX, e.clientY, e.timeStamp) && !wasLocked) track.current?.setPointerCapture(e.pointerId);
  };
  const onPointerUp = (e: ReactPointerEvent) => {
    if (e.pointerType !== 'touch') end(e.clientX, e.clientY);
  };
  // A drag that ends over a link or button isn't a click. A tap beside the cards closes.
  const onClickCapture = (e: ReactMouseEvent) => {
    if (Date.now() - draggedAt.current < 250) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const onTrackClick = (e: ReactMouseEvent) => {
    if (!(e.target as Element).closest('.post-card')) close(1);
  };

  if (!current) return null;
  // The current card and one either side: enough to drag into, and their text loads while you read.
  const shown = posts.map((p, i) => ({ ...p, i })).slice(Math.max(0, index - 1), index + 2);
  // Dragging up or down clears the blur as it goes (by its radius, not opacity: see `.post-blur`).
  const clear = Math.min(1, Math.abs(dy) / 500);
  const fade: CSSProperties | undefined = closing || !dy ? undefined : { backdropFilter: `blur(${16 * (1 - clear)}px)`, WebkitBackdropFilter: `blur(${16 * (1 - clear)}px)`, transition: 'none' };

  return (
    <>
      <div className={`post-blur${closing ? ' out' : ''}`} style={fade} onClick={() => close(1)} aria-hidden="true" />
      <div ref={deck} className="post-deck" role="dialog" aria-modal="true" aria-label={`Preview: ${current.item.title}`} aria-describedby="post-deck-hint" tabIndex={-1}>
        <div className="post-deck-move" style={{ transform: dy ? `translateY(${dy}px)` : undefined, transition: lift }}>
          <div
            ref={track}
            className="post-deck-track"
            style={{ transform: dx ? `translateX(${dx}px)` : undefined, transition: slide }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => (gesture.current = null)}
            onClickCapture={onClickCapture}
            onClick={onTrackClick}
          >
            {shown.map(({ item, state, i }) => (
              <article
                key={item.id}
                className="post-card"
                aria-hidden={i !== index}
                style={{
                  left: (width - card) / 2 + (i - index) * step,
                  width: card,
                  transform: flying && i === index ? `translateX(${flying * width * 1.2}px) rotate(${flying * 14}deg)` : undefined,
                  transition: flying ? `transform ${FLY_MS}ms cubic-bezier(0.4, 0, 1, 1)` : undefined,
                }}
              >
                <header className="post-card-head">
                  <p className="post-card-blog">{[feed?.title, shortDate(item.publishedAt ?? item.firstSeenAt), state.added ? 'In your queue' : state.dismissed ? 'Skipped' : ''].filter(Boolean).join(' · ')}</p>
                  <h2 className="post-card-title">{item.title}</h2>
                </header>
                <PreviewText item={item} url={postLink(item, feed)} online={online} />
              </article>
            ))}
          </div>
          <p id="post-deck-hint" className="sr-only">
            Swipe left or right, or use the arrow keys, for this blog’s other posts. Swipe up or down, or press Escape, to close.
          </p>
          <div className={`post-card-actions${closing ? ' out' : ''}`}>
            <button className="btn outline" onClick={() => choose('skip')}>
              <Icon name={current.state.added ? 'trash' : 'close'} size={20} />
              {current.state.added ? 'Remove' : 'Never mind'}
            </button>
            <button className="btn primary" onClick={() => choose('add')}>
              <Icon name={current.state.added ? 'check' : 'add'} size={20} stroke={2} />
              {current.state.added ? 'Added' : 'Add to queue'}
            </button>
          </div>
        </div>
      </div>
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
