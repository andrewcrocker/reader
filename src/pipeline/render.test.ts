import { beforeEach, expect, it, vi } from 'vitest';
import type { Article } from '../db';

// finalize with a fake database and a fake MP3 encoder that records what it's given.
const h = vi.hoisted(() => {
  const rows = new Map<number, { i: number; pcm: ArrayBuffer; sampleRate: number }>();
  const state = { article: {} as Record<string, unknown>, pieces: [] as number[], inFlight: 0, peak: 0, closed: 0, failAt: -1, saved: null as Blob | null };
  const db = {
    articles: { get: async () => state.article, update: async (_id: string, p: object) => void Object.assign(state.article, p) },
    renderedChunks: {
      get: async ([, i]: [string, number]) => rows.get(i),
      where: () => ({ equals: () => ({ count: async () => rows.size, delete: async () => rows.clear() }) }),
    },
    transaction: async (_m: string, _a: unknown, _b: unknown, fn: () => Promise<void>) => fn(),
  };
  class Mp3File {
    async append(pcm: Int16Array) {
      if (state.pieces.length === state.failAt) throw new Error('encoder died');
      state.peak = Math.max(state.peak, ++state.inFlight);
      await new Promise((r) => setTimeout(r, 0));
      state.inFlight--;
      state.pieces.push(pcm.length);
    }
    async finish() {
      return new Blob(['mp3'], { type: 'audio/mpeg' });
    }
    close() {
      state.closed++;
    }
  }
  return { rows, state, db, Mp3File };
});
vi.mock('../db', () => ({ db: h.db }));
vi.mock('../audio/encode', () => ({ Mp3File: h.Mp3File }));
vi.mock('../audio/storage', () => ({ saveAudio: async (_id: string, b: Blob, ext: string) => ((h.state.saved = b), `k.${ext}`) }));
const { finalize } = await import('./render');

const RATE = 24_000;
const make = (): Article =>
  ({
    id: 'a',
    sentences: [0, 1, 2].map((i) => ({ i, text: `Sentence ${i}.` })),
    chunks: [0, 1, 2].map((i) => ({ i, text: 't', sentenceStart: i, sentenceCount: 1, pauseAfter: 0.5 })),
  }) as unknown as Article;

beforeEach(() => {
  Object.assign(h.state, { article: {}, pieces: [], inFlight: 0, peak: 0, closed: 0, failAt: -1, saved: null });
  h.rows.clear();
  for (const i of [0, 1, 2]) h.rows.set(i, { i, pcm: new Int16Array(RATE * (i + 1)).buffer, sampleRate: RATE });
});

it('encodes one chunk at a time, in order, each with its pause, and times the sentences', async () => {
  await finalize(make());
  expect(h.state.pieces).toEqual([1.5, 2.5, 3.5].map((s) => s * RATE));
  expect(h.state.peak).toBe(1);
  expect(h.state.closed).toBe(1);
  expect(h.state.article).toMatchObject({ status: 'ready', audioKey: 'k.mp3', durationSec: 7.5 });
  expect((h.state.article.sentences as { start: number; end: number }[]).map((s) => [s.start, s.end])).toEqual([[0, 1], [1.5, 3.5], [4, 7]]);
  expect(h.rows.size).toBe(0);
});

it('falls back to a complete WAV with the same timing when the encoder fails partway', async () => {
  h.state.failAt = 1;
  vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
  await finalize(make());
  expect(h.state.article).toMatchObject({ audioKey: 'k.wav', durationSec: 7.5 });
  expect(h.state.saved!.size).toBe(44 + 7.5 * RATE * 2);
  expect(h.state.closed).toBe(1);
});

it('refuses to build a file with a chunk missing', async () => {
  h.rows.delete(1);
  await expect(finalize(make())).rejects.toThrow('expected 3 chunks, found 2');
});
