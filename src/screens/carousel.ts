// The preview carousel's gesture rules (DESIGN §11a). Pure, so the feel can be tested without a finger.

/** How far (a share of one step) or how fast (px per ms) a sideways drag must go to move to the next card. */
export const PAGE_DISTANCE = 0.3;
export const FLICK_SPEED = 0.35;
/** How far (px) or how fast a drag up or down must go to close the carousel. */
export const DISMISS_DISTANCE = 110;
export const DISMISS_SPEED = 0.5;
/** Past the first or last card, the drag gives this share of the finger's travel. */
export const RUBBER = 0.35;

export type Axis = 'x' | 'y' | 'scroll';

/**
 * What a drag is for, decided on its first few pixels. Sideways moves the carousel. Up or down closes
 * it, but only once the card's text can't scroll further that way; until then the text scrolls.
 */
export function lockAxis(mx: number, my: number, atTop: boolean, atBottom: boolean): Axis {
  if (Math.abs(mx) > Math.abs(my)) return 'x';
  return (my > 0 && atTop) || (my < 0 && atBottom) ? 'y' : 'scroll';
}

/** A sideways drag as the carousel shows it: past either end, it pulls back like a rubber band. */
export function rubber(dx: number, index: number, count: number): number {
  return (index === 0 && dx > 0) || (index >= count - 1 && dx < 0) ? dx * RUBBER : dx;
}

/** Speed (px per ms) over the last 100 ms of a drag, from samples of one axis. */
export function velocity(samples: { v: number; t: number }[]): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  const first = samples.find((s) => last.t - s.t <= 100) ?? last;
  return last.t === first.t ? 0 : (last.v - first.v) / (last.t - first.t);
}

/**
 * The card a sideways drag lands on. Far enough, or a flick the same way, moves one card; anything
 * less snaps back. Never past either end.
 */
export function settle({ dx, v, step, index, count }: { dx: number; v: number; step: number; index: number; count: number }): number {
  let dir = 0;
  if (Math.abs(dx) > step * PAGE_DISTANCE) dir = dx < 0 ? 1 : -1;
  else if (Math.abs(v) > FLICK_SPEED && Math.sign(v) === Math.sign(dx)) dir = v < 0 ? 1 : -1;
  return Math.max(0, Math.min(count - 1, index + dir));
}

/** How long the glide to the next card takes: quicker after a fast flick, so the card keeps its momentum. */
export function glideMs(remaining: number, v: number): number {
  return Math.round(Math.max(200, Math.min(420, (Math.abs(remaining) / Math.max(Math.abs(v), 0.8)) * 1.4)));
}

/** Whether an up or down drag, let go, closes the carousel. */
export function dismisses(dy: number, vy: number): boolean {
  return Math.abs(dy) > DISMISS_DISTANCE || (Math.abs(dy) > 20 && Math.abs(vy) > DISMISS_SPEED && Math.sign(vy) === Math.sign(dy));
}
