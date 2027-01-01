import type { Mp3In, Mp3Out } from './mp3.worker';

export const MP3_KBPS = 48;

/**
 * One continuous MP3, encoded off the main thread a piece at a time. Await each `append` before the
 * next: a long article's PCM is hundreds of megabytes, so only one piece may be in memory at once.
 */
export class Mp3File {
  private worker = new Worker(new URL('./mp3.worker.ts', import.meta.url), { type: 'module' });
  private parts: Blob[] = [];
  private settle: { resolve: (m: Mp3Out) => void; reject: (err: Error) => void } | null = null;
  private failed: Error | null = null;

  constructor(sampleRate: number) {
    this.worker.onmessage = (e: MessageEvent<Mp3Out>) => {
      if (e.data.type === 'error') this.fail(new Error(e.data.message));
      else this.settle?.resolve(e.data);
    };
    this.worker.onerror = (e) => this.fail(new Error(e.message || 'mp3 worker failed'));
    this.worker.postMessage({ type: 'start', sampleRate, kbps: MP3_KBPS, stream: true } satisfies Mp3In);
  }

  /** Encodes one piece. Its buffer is transferred (detached). */
  async append(pcm: Int16Array<ArrayBuffer>): Promise<void> {
    const buf = pcm.byteLength === pcm.buffer.byteLength ? pcm.buffer : pcm.slice().buffer;
    const m = await this.ask({ type: 'append', pcm: buf }, [buf]);
    // As a Blob, so the browser can keep it out of the page's memory.
    if (m.type === 'bytes' && m.data.byteLength) this.parts.push(new Blob([m.data]));
  }

  async finish(): Promise<Blob> {
    const m = await this.ask({ type: 'finish' });
    if (m.type === 'done') this.parts.push(m.blob);
    return new Blob(this.parts, { type: 'audio/mpeg' });
  }

  close(): void {
    this.worker.terminate();
  }

  private ask(m: Mp3In, transfer: Transferable[] = []): Promise<Mp3Out> {
    return new Promise((resolve, reject) => {
      if (this.failed) return reject(this.failed);
      this.settle = { resolve, reject };
      this.worker.postMessage(m, transfer);
    });
  }

  private fail(err: Error): void {
    this.failed = err;
    this.settle?.reject(err);
  }
}

/** Encodes PCM parts to one MP3 off the main thread. The parts are left intact. */
export async function encodeMp3(parts: Int16Array[], sampleRate: number): Promise<Blob> {
  const mp3 = new Mp3File(sampleRate);
  try {
    for (const p of parts) await mp3.append(new Int16Array(p));
    return await mp3.finish();
  } finally {
    mp3.close();
  }
}
