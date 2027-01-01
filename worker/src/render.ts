import type { Hono } from 'hono';
import { cacheStats, splitLookups } from './voiceCache';

// Server voices (plan: "Server Kokoro"). The app sends an article's chunks once; a Workflow renders
// them through the voice host and keeps each chunk's MP3 in R2 until the app downloads it, so the
// phone can sleep or close the app meanwhile.

/** Same list as the app's src/tts/voices.ts. */
export const VOICES = ['af_heart', 'af_bella', 'am_michael'] as const;

/**
 * Enough for MAX_ARTICLE_CHARS at about 170 characters a chunk, what a long talk transcript averaged. Keeps a job to 24 parts
 * (PART_SIZE), so reading its status takes at most 48 Workflow calls, under the free plan's 50 a request.
 */
export const MAX_CHUNKS = 720;
export const MAX_CHUNK_CHARS = 600;
export const MAX_ARTICLE_CHARS = 120_000;
/** About 33 ten-minute articles a day, which keeps a month under $10 at $0.99 per million characters. */
export const DEFAULT_DAILY_CHAR_CAP = 330_000;

export type RenderEnv = {
  AUDIO: R2Bucket;
  RENDER: Workflow<PartParams>;
  QUOTA: DurableObjectNamespace<QuotaApi & Rpc.DurableObjectBranded>;
  DEEPINFRA_API_KEY: string;
  RESEND_API_KEY?: string;
  ALERT_EMAIL?: string;
  DAILY_CHAR_CAP?: string;
  /** The shared voice cache (spec/VOICE_CACHE.md): "on" (or 1, true, yes) turns it on. Off when unset. */
  VOICE_CACHE?: string;
};

/** True when the owner has turned the voice cache on. */
export const cacheEnabled = (env: Pick<RenderEnv, 'VOICE_CACHE'>): boolean => /^(1|true|on|yes)$/i.test((env.VOICE_CACHE ?? '').trim());

/** `key` is where a chunk's audio goes in the voice cache; only chunks of a cache job carry one. */
export type RenderChunk = { i: number; text: string; key?: string };
export type RenderParams = { voice: string; chunks: RenderChunk[] };
/** A request to /render. `cacheable` is only ever `true` (the app sends it for articles fetched from a URL). */
export type RenderRequest = RenderParams & { cacheable?: true };
/** One Workflow run: a slice of an article's chunks, written under the article's job id. */
export type PartParams = RenderParams & { job: string };

/**
 * Chunks per Workflow run. On the Workers free plan a run may make only 50 outside requests, and
 * each chunk is one request to the voice host (plus one per retry), so long articles are split.
 */
export const PART_SIZE = 30;

export function splitParts<T>(items: T[], size = PART_SIZE): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < items.length; i += size) parts.push(items.slice(i, i + size));
  return parts;
}

/** A job's status from its parts': failed if any failed, done when all are, else still going. */
export function combineStatus(statuses: string[]): string {
  if (!statuses.length) return 'unknown';
  if (statuses.some((s) => s === 'errored' || s === 'terminated')) return 'errored';
  if (statuses.every((s) => s === 'complete')) return 'complete';
  if (statuses.every((s) => s === 'unknown')) return 'unknown';
  return 'running';
}

const partId = (job: string, k: number) => `${job}-p${k}`;
const manifestKey = (job: string) => `jobs/${job}/job.json`;

/**
 * What a job's manifest holds. A cache job also lists the chunks the voice cache already had
 * (`chunks`: index to cache key, `secs`: index to length), which are not copied into jobs/<job>/;
 * `parts` then counts only the Workflow runs for the chunks that did need rendering (maybe none).
 */
export type Manifest = { parts: number; chunks?: Record<string, string>; secs?: Record<string, number> };

async function readManifest(env: RenderEnv, job: string): Promise<Manifest | null> {
  const m = await env.AUDIO.get(manifestKey(job));
  return m ? ((await m.json()) as Manifest) : null;
}

/** What the quota counter answers for a reservation. */
export type Reservation = { ok: boolean; used: number; cap: number; alert?: 80 | 100; retryAt: number };
/** What the voice cache holds for one chunk: its object key, and for a hit its length and size. */
export type Lookup = { i: number; key: string; sec?: number; bytes?: number };
export interface QuotaApi {
  reserve(chars: number, cap: number, now: number): Promise<Reservation>;
  /** Looks each chunk up in the voice cache, then reserves the budget for the chunks it didn't have. */
  reserveMisses(voice: string, chunks: RenderChunk[], cap: number, now: number): Promise<Reservation & { lookups: Lookup[] }>;
}

/** Returns the parsed request, or an error message. */
export function parseRenderRequest(body: unknown): RenderRequest | string {
  if (!body || typeof body !== 'object') return 'expected a JSON body';
  const { voice, chunks, cacheable } = body as Partial<RenderParams> & { cacheable?: unknown };
  if (typeof voice !== 'string' || !(VOICES as readonly string[]).includes(voice)) return `unknown voice: ${String(voice)}`;
  if (!Array.isArray(chunks) || !chunks.length) return 'no chunks';
  if (chunks.length > MAX_CHUNKS) return 'too many chunks';
  let total = 0;
  const seen = new Set<number>();
  for (const c of chunks) {
    if (!c || !Number.isInteger(c.i) || c.i < 0 || seen.has(c.i)) return 'bad chunk index';
    if (typeof c.text !== 'string' || !c.text.trim()) return `empty chunk ${c.i}`;
    if (c.text.length > MAX_CHUNK_CHARS) return `chunk ${c.i} too long`;
    seen.add(c.i);
    total += c.text.length;
  }
  if (total > MAX_ARTICLE_CHARS) return 'article too long';
  const req: RenderRequest = { voice, chunks: chunks.map((c) => ({ i: c.i, text: c.text })) };
  if (cacheable === true) req.cacheable = true; // anything else, or missing, means "not cacheable"
  return req;
}

export const charCount = (p: RenderParams) => p.chunks.reduce((n, c) => n + c.text.length, 0);

/** UTC day the quota counts against, and when it resets. */
export function quotaDay(now: number): { day: string; resetsAt: number } {
  const d = new Date(now);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return { day: new Date(start).toISOString().slice(0, 10), resetsAt: start + 86_400_000 };
}

/** The counter's rule, kept pure so it's testable: reserve if it fits, alert once at 80% and once when refused. */
export function applyReservation(
  state: { day: string; used: number; alerted80: boolean; alerted100: boolean },
  chars: number,
  cap: number,
  now: number,
): { state: typeof state; result: Reservation } {
  const { day, resetsAt } = quotaDay(now);
  const s = state.day === day ? { ...state } : { day, used: 0, alerted80: false, alerted100: false };
  if (s.used + chars > cap) {
    const alert = s.alerted100 ? undefined : (100 as const);
    s.alerted100 = true;
    return { state: s, result: { ok: false, used: s.used, cap, alert, retryAt: resetsAt } };
  }
  s.used += chars;
  let alert: 80 | undefined;
  if (!s.alerted80 && s.used >= cap * 0.8) {
    s.alerted80 = true;
    alert = 80;
  }
  return { state: s, result: { ok: true, used: s.used, cap, alert, retryAt: resetsAt } };
}

/** `left` lets the app send shorter articles that still fit. */
const busyBody = (r: Reservation) => ({ error: 'busy', retryAt: r.retryAt, left: Math.max(0, r.cap - r.used) });

export const chunkKey = (job: string, i: number) => `jobs/${job}/${i}.mp3`;
const JOB_ID = /^[0-9a-f-]{36}$/;

export function registerRenderRoutes<E extends RenderEnv>(app: Hono<{ Bindings: E }>) {
  /**
   * POST /render {voice, chunks:[{i,text}], cacheable?} → 202 {job}, or 429 {error:'busy', retryAt, left} when it doesn't fit the day's budget.
   * With VOICE_CACHE on and `cacheable: true`, chunks the voice cache already has are not rendered or charged (voiceCache.ts).
   */
  app.post('/render', async (c) => {
    const parsed = parseRenderRequest(await c.req.json().catch(() => null));
    if (typeof parsed === 'string') return c.json({ error: parsed }, 400);
    if (!c.env.DEEPINFRA_API_KEY) return c.json({ error: 'voices misconfigured: DEEPINFRA_API_KEY unset' }, 500);

    const cap = Number(c.env.DAILY_CHAR_CAP) || DEFAULT_DAILY_CHAR_CAP;
    const quota = c.env.QUOTA.get(c.env.QUOTA.idFromName('global'));
    const now = Date.now();
    // Off, or not cacheable: exactly what /render did before the cache existed.
    if (!(parsed.cacheable && cacheEnabled(c.env))) {
      const r = await quota.reserve(charCount(parsed), cap, now);
      if (r.alert) c.executionCtx.waitUntil(sendCapAlert(c.env, r));
      if (!r.ok) return c.json(busyBody(r), 429);

      const job = crypto.randomUUID();
      const parts = splitParts(parsed.chunks);
      await c.env.AUDIO.put(manifestKey(job), JSON.stringify({ parts: parts.length }));
      for (const [k, chunks] of parts.entries()) {
        await c.env.RENDER.create({ id: partId(job, k), params: { job, voice: parsed.voice, chunks } });
      }
      return c.json({ job, chunks: parsed.chunks.length }, 202);
    }

    // The counter looks every chunk up (a free-plan request has ~10 ms of CPU, a Durable Object 30 s)
    // and reserves the budget for the misses only, so a cached article costs nothing and is never "busy".
    const r = await quota.reserveMisses(parsed.voice, parsed.chunks, cap, now);
    if (r.alert) c.executionCtx.waitUntil(sendCapAlert(c.env, r));
    if (!r.ok) return c.json(busyBody(r), 429);

    const job = crypto.randomUUID();
    const { hits, misses } = splitLookups(parsed.chunks, r.lookups);
    const parts = splitParts(misses); // 30 voice host calls a part, as before; hits need no Workflow run
    const manifest: Manifest = { parts: parts.length, chunks: {}, secs: {} };
    for (const h of hits) {
      manifest.chunks![h.i] = h.key;
      manifest.secs![h.i] = h.sec!;
    }
    await c.env.AUDIO.put(manifestKey(job), JSON.stringify(manifest));
    for (const [k, chunks] of parts.entries()) {
      await c.env.RENDER.create({ id: partId(job, k), params: { job, voice: parsed.voice, chunks } });
    }
    // Counts only, no text: so the owner can size the cache from real use (spec/VOICE_CACHE.md).
    console.log(JSON.stringify({ event: 'voice-cache', job, ...cacheStats(parsed.chunks, r.lookups) }));
    return c.json({ job, chunks: parsed.chunks.length }, 202);
  });

  /** GET /render/:job → {status, ready:[{i, sec}]}; `ready` lists chunks the app can download now. */
  app.get('/render/:job', async (c) => {
    const job = c.req.param('job');
    if (!JOB_ID.test(job)) return c.json({ error: 'bad job id' }, 400);
    // A part we can't look up is 'unknown': finished and cleaned up, or never existed. `ready` still says what's there.
    const manifest = await readManifest(c.env, job);
    const n = manifest?.parts ?? 0;
    const statuses = await Promise.all(
      Array.from({ length: n }, (_, k) =>
        c.env.RENDER.get(partId(job, k))
          .then((inst) => inst.status())
          .then((s) => s.status as string)
          .catch(() => 'unknown'),
      ),
    );
    // A job with a manifest but no parts was served entirely from the voice cache: done already.
    const status = manifest && n === 0 ? 'complete' : combineStatus(statuses);
    const ready: { i: number; sec: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.env.AUDIO.list({ prefix: `jobs/${job}/`, cursor, include: ['customMetadata'] });
      for (const o of page.objects) {
        if (!o.key.endsWith('.mp3')) continue;
        const i = Number(o.key.slice(o.key.lastIndexOf('/') + 1, -'.mp3'.length));
        ready.push({ i, sec: Number(o.customMetadata?.sec ?? 0) });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    // Chunks the voice cache served are ready from the start, with the length stored on the cached audio.
    for (const [i, sec] of Object.entries(manifest?.secs ?? {})) ready.push({ i: Number(i), sec });
    ready.sort((a, b) => a.i - b.i);
    return c.json({ status, ready }, 200, { 'Cache-Control': 'no-store' });
  });

  /** GET /render/:job/:i → that chunk's MP3. */
  app.get('/render/:job/:i', async (c) => {
    const job = c.req.param('job');
    const i = Number(c.req.param('i'));
    if (!JOB_ID.test(job) || !Number.isInteger(i)) return c.json({ error: 'bad request' }, 400);
    let obj = await c.env.AUDIO.get(chunkKey(job, i));
    if (!obj) {
      // Not in the job's own folder: it may be one the voice cache served (the manifest says which key).
      const key = (await readManifest(c.env, job))?.chunks?.[i];
      obj = key ? await c.env.AUDIO.get(key) : null;
    }
    if (!obj) return c.json({ error: 'not ready' }, 404);
    return new Response(obj.body, {
      headers: {
        'Content-Type': 'audio/mpeg',
        'X-Chunk-Seconds': obj.customMetadata?.sec ?? '',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
      },
    });
  });

  /** DELETE /render/:job → drop the server's copy once the app has it (a 7-day R2 rule catches the rest). Only jobs/<job>/: the voice cache is never touched. */
  app.delete('/render/:job', async (c) => {
    const job = c.req.param('job');
    if (!JOB_ID.test(job)) return c.json({ error: 'bad job id' }, 400);
    const n = (await readManifest(c.env, job))?.parts ?? 0;
    await Promise.all(
      Array.from({ length: n }, (_, k) =>
        c.env.RENDER.get(partId(job, k))
          .then((inst) => inst.terminate())
          .catch(() => {}), // already finished
      ),
    );
    let cursor: string | undefined;
    do {
      const page = await c.env.AUDIO.list({ prefix: `jobs/${job}/`, cursor });
      if (page.objects.length) await c.env.AUDIO.delete(page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return c.body(null, 204);
  });
}

/** One chunk through the voice host. Returns MP3 bytes with the per-file header frame removed. */
export async function synthesizeChunk(env: Pick<RenderEnv, 'DEEPINFRA_API_KEY'>, voice: string, text: string): Promise<{ mp3: Uint8Array; sec: number }> {
  const res = await fetch('https://api.deepinfra.com/v1/openai/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.DEEPINFRA_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'hexgrad/Kokoro-82M', input: text, voice, response_format: 'mp3' }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new VoiceHostError(res.status, (await res.text()).slice(0, 200));
  return stripHeaderFrames(new Uint8Array(await res.arrayBuffer()));
}

/**
 * One chunk through the voice host into jobs/<job>/<i>.mp3. A chunk of a cache job has a `key`: its
 * audio is also kept there for the next article with the same text, with its length in the metadata.
 * This never touches the daily budget, which /render settled up front, so a retried step costs the
 * voice host a call at most, never the budget twice.
 */
export async function renderChunk(
  env: Pick<RenderEnv, 'AUDIO' | 'DEEPINFRA_API_KEY'>,
  job: string,
  voice: string,
  chunk: RenderChunk,
  synth: typeof synthesizeChunk = synthesizeChunk,
): Promise<number> {
  const { mp3, sec } = await synth(env, voice, chunk.text);
  const meta = { customMetadata: { sec: sec.toFixed(3) } };
  await env.AUDIO.put(chunkKey(job, chunk.i), mp3, meta);
  // Best effort, and never an empty result: the chunk is already safe in the job.
  if (chunk.key && sec > 0 && mp3.length) await env.AUDIO.put(chunk.key, mp3, meta).catch(() => {});
  return sec;
}

export class VoiceHostError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`voice host HTTP ${status}: ${body}`);
  }
  /** 4xx other than rate limits won't get better on retry. */
  get permanent() {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

const BITRATES: Record<number, number[]> = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const TAGS = ['Xing', 'Info', 'VBRI'].map((t) => [...t].map((ch) => ch.charCodeAt(0)));

/**
 * Drops ID3 tags and the Xing/Info header frame each encoded file starts with, so chunks can be
 * joined and players see the real length; returns the audio's duration from the frame count.
 * Layer III only, which is all the voice host sends.
 */
export function stripHeaderFrames(b: Uint8Array): { mp3: Uint8Array; sec: number } {
  const keep: Uint8Array[] = [];
  let sec = 0;
  let i = 0;
  while (i + 4 <= b.length) {
    if (b[i] === 0x49 && b[i + 1] === 0x44 && b[i + 2] === 0x33 && i + 10 <= b.length) {
      const size = ((b[i + 6] & 127) << 21) | ((b[i + 7] & 127) << 14) | ((b[i + 8] & 127) << 7) | (b[i + 9] & 127);
      i += 10 + size;
      continue;
    }
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) {
      i++;
      continue;
    }
    const version = (b[i + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const kbps = BITRATES[version === 3 ? 1 : 2][b[i + 2] >> 4];
    const rate = SAMPLE_RATES[version]?.[(b[i + 2] >> 2) & 3];
    if (!kbps || !rate) {
      i++;
      continue;
    }
    const samples = version === 3 ? 1152 : 576;
    const len = Math.floor(((samples / 8) * kbps * 1000) / rate) + ((b[i + 2] >> 1) & 1);
    const frame = b.subarray(i, Math.min(i + len, b.length));
    if (!hasTag(frame)) {
      keep.push(frame);
      sec += samples / rate;
    }
    i += len;
  }
  const out = new Uint8Array(keep.reduce((n, f) => n + f.length, 0));
  let o = 0;
  for (const f of keep) {
    out.set(f, o);
    o += f.length;
  }
  return { mp3: out, sec };
}

function hasTag(frame: Uint8Array): boolean {
  // The tag sits right after the side info, within the first ~40 bytes.
  const end = Math.min(frame.length - 4, 48);
  for (let j = 4; j <= end; j++) {
    if (TAGS.some((t) => t.every((ch, k) => frame[j + k] === ch))) return true;
  }
  return false;
}

/** Too little left for a typical article, rather than one long article not fitting. */
const budgetSpent = (r: Reservation) => r.cap - r.used < 10_000;

/**
 * The alert email's text. Running out is rare, so that email says how to raise the budget for one day and
 * put it back: a deploy with `--var` changes the cap at once, and the next normal deploy restores wrangler.toml's.
 */
export function capAlertText(r: Reservation): string {
  const resets = new Date(r.retryAt).toUTCString();
  if (r.alert !== 100) {
    return `Reader has used ${r.used.toLocaleString('en-US')} of today's ${r.cap.toLocaleString('en-US')} voice characters. It resets ${resets}.`;
  }
  return [
    budgetSpent(r)
      ? `Reader refused a voice request: today's budget of ${r.cap.toLocaleString('en-US')} characters is used up. Articles wait and finish after the reset (${resets}).`
      : `A long article is waiting: it needs more than what's left of today's voice budget (${r.used.toLocaleString('en-US')} of ${r.cap.toLocaleString('en-US')} characters used). Shorter articles still go through. It tries again after the reset (${resets}).`,
    `To raise it for today (this doubles it; every extra character is billed), run from the repo root:\n  npx wrangler deploy --config worker/wrangler.toml --var DAILY_CHAR_CAP:${r.cap * 2}`,
    'Waiting articles try again within 15 minutes. To start them now, select them in Reader and tap Refresh.',
    `After the reset, put it back with a normal deploy:\n  npm run deploy:worker`,
  ].join('\n\n');
}

/** Email the owner when the daily voice budget hits 80% or runs out (Resend; sends only to its account address). */
export async function sendCapAlert(env: Pick<RenderEnv, 'RESEND_API_KEY' | 'ALERT_EMAIL'>, r: Reservation): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  const pct = r.alert !== 100 ? '80% used' : budgetSpent(r) ? 'used up' : 'too low for a long article';
  const text = capAlertText(r);
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Reader <onboarding@resend.dev>', to: [env.ALERT_EMAIL], subject: `Reader: voice budget ${pct}`, text }),
  }).catch(() => {});
}
