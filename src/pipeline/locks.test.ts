import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shouldTakeOver, withLock, type Held } from './locks';

// A small Web Locks stand-in: one holder per name, a waiting line, `steal` and `signal`.
type Req = { cb: () => Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function fakeLocks() {
  const holder = new Map<string, Req>();
  const line = new Map<string, Req[]>();
  const grant = (name: string, r: Req) => {
    holder.set(name, r);
    r.cb().then(
      (v) => {
        if (holder.get(name) === r) release(name);
        r.resolve(v);
      },
      (e) => {
        if (holder.get(name) === r) release(name);
        r.reject(e);
      },
    );
  };
  const release = (name: string) => {
    holder.delete(name);
    const next = line.get(name)?.shift();
    if (next) grant(name, next);
  };
  return {
    holder,
    query: async () => ({ held: [...holder.keys()].map((name) => ({ name })) }),
    request(name: string, opts: { steal?: boolean; signal?: AbortSignal }, cb: () => Promise<unknown>) {
      return new Promise((resolve, reject) => {
        const r: Req = { cb, resolve, reject };
        if (opts.steal) {
          const old = holder.get(name);
          if (old) old.reject(new DOMException('stolen', 'AbortError'));
          grant(name, r);
        } else if (!holder.has(name)) grant(name, r);
        else {
          line.set(name, [...(line.get(name) ?? []), r]);
          opts.signal?.addEventListener('abort', () => {
            line.set(name, (line.get(name) ?? []).filter((x) => x !== r));
            reject(new DOMException('aborted', 'AbortError'));
          });
        }
      });
    },
  };
}

let locks: ReturnType<typeof fakeLocks>;
let front = false;
const listeners = new Set<() => void>();

beforeEach(() => {
  locks = fakeLocks();
  front = false;
  listeners.clear();
  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('document', {
    get visibilityState() {
      return front ? 'visible' : 'hidden';
    },
    hasFocus: () => front,
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f),
  });
  vi.stubGlobal('window', { addEventListener: (_: string, f: () => void) => listeners.add(f), removeEventListener: (_: string, f: () => void) => listeners.delete(f) });
});
afterEach(() => vi.unstubAllGlobals());

/** Another copy of the app holding `name` and never letting go (paused in the background). */
function pausedCopy(name: string) {
  let lostIt = false;
  void locks.request(name, {}, () => new Promise(() => {})).catch(() => (lostIt = true));
  return { lost: () => lostIt };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('shouldTakeOver', () => {
  it('only in front, from someone else', () => {
    expect(shouldTakeOver({ inFront: true, mine: false, heldElsewhere: true })).toBe(true);
    expect(shouldTakeOver({ inFront: false, mine: false, heldElsewhere: true })).toBe(false);
    expect(shouldTakeOver({ inFront: true, mine: true, heldElsewhere: true })).toBe(false);
    expect(shouldTakeOver({ inFront: true, mine: false, heldElsewhere: false })).toBe(false);
  });
});

describe('withLock', () => {
  it('takes over from a paused copy when in front', async () => {
    const other = pausedCopy('render');
    front = true;
    expect(await withLock('render', async () => 'done')).toBe('done');
    expect(other.lost()).toBe(true);
  });

  it('waits its turn when in the background', async () => {
    pausedCopy('waits');
    let ran = false;
    void withLock('waits', async () => (ran = true));
    await tick();
    expect(ran).toBe(false);
  });

  it('jumps the line once it comes to the front', async () => {
    const other = pausedCopy('jump');
    const p = withLock('jump', async () => 'mine now');
    await tick();
    front = true;
    for (const f of [...listeners]) f();
    expect(await p).toBe('mine now');
    expect(other.lost()).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it('tells the holder it lost the lock, and still finishes its work', async () => {
    let held: Held | undefined;
    let finish!: () => void;
    const first = withLock('told', (h) => {
      held = h;
      return new Promise<string>((r) => (finish = () => r('first')));
    });
    await tick();
    await locks.request('told', { steal: true }, async () => {});
    await tick();
    expect(held!.lost).toBe(true);
    finish();
    expect(await first).toBe('first');
  });

  it('never takes a lock from its own page', async () => {
    front = true;
    const order: string[] = [];
    let finish!: () => void;
    const a = withLock('submit', async (h) => {
      await new Promise<void>((r) => (finish = r));
      order.push(h.lost ? 'a lost' : 'a');
    });
    await tick();
    const b = withLock('submit', async () => void order.push('b'));
    await tick();
    finish();
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });
});
