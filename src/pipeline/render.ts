import { db, type Article } from '../db';
import { floatToInt16, silence, SAMPLE_RATE, wavFromBlobs } from '../audio/pcm';
import { Mp3File } from '../audio/encode';
import { saveAudio } from '../audio/storage';
import type { KokoroEngine } from '../tts/engine';
import { placeChunk } from './timeline';

/**
 * Renders any chunks not yet saved, then concatenates everything into one audio file
 * and writes sentence timings. Safe to call again after an interruption.
 */
/** `getEngine` is asked before every chunk, so the engine can be swapped mid-article (e.g. back onto the GPU). */
export async function renderArticle(article: Article, getEngine: () => Promise<KokoroEngine>, isCancelled: () => boolean): Promise<void> {
  const chunks = article.chunks ?? [];
  if (!chunks.length) throw new Error('nothing to render');
  const voice = article.voice!;

  const done = new Set(
    (await db.renderedChunks.where('articleId').equals(article.id).primaryKeys()).map(([, i]) => i),
  );

  for (const chunk of chunks) {
    if (done.has(chunk.i)) continue;
    if (isCancelled()) return;
    const engine = await getEngine();
    if (isCancelled()) return;
    const { pcm, sampleRate, ms } = await engine.synthesize(chunk.text, voice);
    const sec = pcm.length / sampleRate;
    console.debug(`chunk ${chunk.i + 1}/${chunks.length}: ${sec.toFixed(1)} s of audio in ${(ms / 1000).toFixed(1)} s (${(sec / (ms / 1000)).toFixed(2)}× real time)`);
    if (!(await db.articles.get(article.id))) return; // deleted mid-render
    const int16 = floatToInt16(pcm);
    await db.renderedChunks.put({ articleId: article.id, i: chunk.i, pcm: int16.buffer as ArrayBuffer, sampleRate });
    done.add(chunk.i);
    await db.articles.update(article.id, { renderProgress: done.size / chunks.length });
  }

  await finalize(article);
}

/** Joins every saved chunk into one audio file with sentence timings. Used by on-device and server renders. */
export async function finalize(article: Article): Promise<void> {
  const chunks = article.chunks!;
  const key = (i: number): [string, number] => [article.id, i];
  const found = await db.renderedChunks.where('articleId').equals(article.id).count();
  if (found !== chunks.length) throw new Error(`expected ${chunks.length} chunks, found ${found}`);

  const sampleRate = (await db.renderedChunks.get(key(chunks[0].i)))?.sampleRate ?? SAMPLE_RATE;
  const sentences = article.sentences.map((s) => ({ ...s }));
  let t = 0;
  // One chunk in memory at a time: a few hours of PCM is more than a phone's page can hold.
  const eachPiece = async (use: (pcm: Int16Array<ArrayBuffer>) => Promise<void> | void) => {
    t = 0;
    for (const chunk of chunks) {
      const row = await db.renderedChunks.get(key(chunk.i));
      if (!row) throw new Error(`chunk ${chunk.i} is missing`);
      const speech = new Int16Array(row.pcm);
      const pause = silence(chunk.pauseAfter, sampleRate);
      const pcm = new Int16Array(speech.length + pause.length);
      pcm.set(speech);
      const dur = speech.length / sampleRate;
      placeChunk(sentences, chunk, t, dur);
      t += dur + chunk.pauseAfter;
      await use(pcm);
    }
  };

  let blob: Blob;
  let ext = 'mp3';
  let mp3: Mp3File | undefined;
  try {
    const file = (mp3 = new Mp3File(sampleRate));
    await eachPiece((pcm) => file.append(pcm));
    blob = await file.finish();
  } catch (err) {
    console.warn('MP3 encode failed, storing WAV', err);
    const pcm: Blob[] = [];
    await eachPiece((p) => void pcm.push(new Blob([p])));
    blob = wavFromBlobs(pcm, sampleRate);
    ext = 'wav';
  } finally {
    mp3?.close();
  }
  const audioKey = await saveAudio(article.id, blob, ext);

  await db.transaction('rw', db.articles, db.renderedChunks, async () => {
    if (!(await db.articles.get(article.id))) return;
    await db.articles.update(article.id, {
      status: 'ready',
      sentences,
      audioKey,
      audioMime: blob.type,
      audioBytes: blob.size,
      durationSec: t,
      renderProgress: 1,
      error: undefined,
    });
    await db.renderedChunks.where('articleId').equals(article.id).delete();
  });
}
