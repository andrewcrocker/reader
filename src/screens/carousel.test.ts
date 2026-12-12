import { describe, expect, it } from 'vitest';
import { dismisses, glideMs, lockAxis, rubber, settle, velocity } from './carousel';

describe('lockAxis', () => {
  it('sideways moves the carousel', () => {
    expect(lockAxis(10, 4, false, false)).toBe('x');
    expect(lockAxis(-10, -4, true, true)).toBe('x');
  });

  it('down closes only from the top of the text, up only from the bottom', () => {
    expect(lockAxis(1, 10, true, false)).toBe('y');
    expect(lockAxis(1, 10, false, true)).toBe('scroll');
    expect(lockAxis(1, -10, false, true)).toBe('y');
    expect(lockAxis(1, -10, true, false)).toBe('scroll');
  });

  it('text too short to scroll closes either way', () => {
    expect(lockAxis(0, 10, true, true)).toBe('y');
    expect(lockAxis(0, -10, true, true)).toBe('y');
  });
});

describe('rubber', () => {
  it('follows the finger between cards, and pulls back past either end', () => {
    expect(rubber(-100, 1, 3)).toBe(-100);
    expect(rubber(100, 0, 3)).toBe(35);
    expect(rubber(-100, 2, 3)).toBe(-35);
    expect(rubber(-100, 0, 1)).toBe(-35);
  });
});

describe('velocity', () => {
  it('measures the last 100 ms only', () => {
    expect(velocity([{ v: 0, t: 0 }, { v: 0, t: 200 }, { v: 50, t: 250 }, { v: 100, t: 300 }])).toBe(1);
    expect(velocity([])).toBe(0);
    expect(velocity([{ v: 5, t: 10 }])).toBe(0);
  });
});

describe('settle', () => {
  const at = (dx: number, v = 0, index = 1, count = 3) => settle({ dx, v, step: 300, index, count });

  it('moves one card when dragged far enough', () => {
    expect(at(-100)).toBe(2);
    expect(at(100)).toBe(0);
  });

  it('snaps back from a short, slow drag', () => {
    expect(at(-60)).toBe(1);
  });

  it('a flick moves a card even when short, but not a flick back the other way', () => {
    expect(at(-40, -0.6)).toBe(2);
    expect(at(-40, 0.6)).toBe(1);
  });

  it('never goes past either end', () => {
    expect(at(200, 1, 0)).toBe(0);
    expect(at(-200, -1, 2)).toBe(2);
  });
});

describe('glideMs', () => {
  it('is quicker after a faster flick, within limits', () => {
    expect(glideMs(200, 2)).toBeLessThan(glideMs(200, 0.9));
    expect(glideMs(5000, 0)).toBe(420);
    expect(glideMs(10, 5)).toBe(200);
  });
});

describe('dismisses', () => {
  it('closes when dragged far enough, or flicked the same way', () => {
    expect(dismisses(130, 0)).toBe(true);
    expect(dismisses(-130, 0)).toBe(true);
    expect(dismisses(40, 0.8)).toBe(true);
    expect(dismisses(40, -0.8)).toBe(false);
    expect(dismisses(60, 0.1)).toBe(false);
  });
});
