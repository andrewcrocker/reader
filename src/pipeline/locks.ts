// Locks shared by every copy of the app (the installed app, browser tabs) and its service worker,
// so only one of them fetches, sends to the voice server or builds audio at a time.
//
// Chrome pauses a page in the background, and a paused page keeps its locks. Without a way out,
// a forgotten browser tab could hold "build audio" forever while the app in front waits. So the
// copy on screen takes a lock over from whoever holds it. The page it was
// taken from is told (`Held.lost`) and stops at its next step. The service worker never takes over.

/** What a holder can check while it works: true once another copy has taken the lock. */
export interface Held {
  lost: boolean;
}

/** Locks this page holds or is waiting for (by count), so it never takes one over from itself. */
const mine = new Map<string, number>();
const isMine = (name: string) => (mine.get(name) ?? 0) > 0;

// Visible is enough: a phone shows one copy at a time. (Focus isn't reported reliably, e.g. in an installed app.)
const inFront = () => typeof document !== 'undefined' && document.visibilityState === 'visible';

/** Take over only when this page is in front, doesn't already have it, and someone else holds it. */
export function shouldTakeOver(o: { inFront: boolean; mine: boolean; heldElsewhere: boolean }): boolean {
  return o.inFront && !o.mine && o.heldElsewhere;
}

async function heldNow(name: string): Promise<boolean> {
  try {
    return !!(await navigator.locks.query()).held?.some((l) => l.name === name);
  } catch {
    return false;
  }
}

/**
 * Runs `fn` holding the lock `name`. If another copy takes it over meanwhile, `held.lost` turns true
 * and this still resolves with `fn`'s result. A page waiting in line takes over once it comes to the front.
 */
export async function withLock<T>(name: string, fn: (held: Held) => Promise<T>): Promise<T> {
  const held: Held = { lost: false };
  if (typeof navigator === 'undefined' || !('locks' in navigator)) return fn(held);
  // Counted before asking, so a second call from this page meanwhile never takes it from the first.
  const already = isMine(name);
  mine.set(name, (mine.get(name) ?? 0) + 1);
  let granted = false;
  let result: Promise<T> | undefined;
  const work = () => {
    granted = true;
    return (result = fn(held));
  };
  const ask = (opts: LockOptions) => navigator.locks.request(name, opts, work) as Promise<T>;
  try {
    const steal = shouldTakeOver({ inFront: inFront(), mine: already, heldElsewhere: !already && (await heldNow(name)) });
    if (steal || already || typeof document === 'undefined') return await ask(steal ? { steal: true } : {});
    return await new Promise<T>((resolve, reject) => {
      const line = new AbortController();
      const done = () => {
        document.removeEventListener('visibilitychange', toFront);
        window.removeEventListener('focus', toFront);
      };
      // Still waiting when the page comes to the front: whoever holds it is likely paused in the background.
      function toFront() {
        if (granted || !inFront()) return;
        done();
        line.abort();
        ask({ steal: true }).then(resolve, reject);
      }
      document.addEventListener('visibilitychange', toFront);
      window.addEventListener('focus', toFront);
      ask({ signal: line.signal }).then(
        (v) => (done(), resolve(v)),
        (e) => {
          if (line.signal.aborted && !granted) return; // left the line to take over
          done();
          reject(e);
        },
      );
    });
  } catch (err) {
    // Taken over: the work keeps going until it next checks `held.lost`. Let it finish quietly.
    if (err instanceof DOMException && err.name === 'AbortError' && result) {
      held.lost = true;
      return await result;
    }
    throw err;
  } finally {
    mine.set(name, (mine.get(name) ?? 1) - 1);
  }
}
