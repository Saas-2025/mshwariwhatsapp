/**
 * ffmpeg-static helpers (moved out of whatsappEngine.ts so the integration API can reuse them).
 */
import { spawn } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';

const run = (args: string[], input: Buffer, label: string): Promise<Buffer> => new Promise((resolve, reject) => {
  const bin = ffmpegStatic as unknown as (string | null);
  if (!bin) return reject(new Error('ffmpeg not available'));
  const ff = spawn(bin, args);
  const out: Buffer[] = [];
  const errs: Buffer[] = [];
  ff.stdout.on('data', (d: Buffer) => out.push(d));
  ff.stderr.on('data', (d: Buffer) => errs.push(d));
  ff.on('error', reject);
  ff.on('close', (code: number) => (code === 0 && out.length)
    ? resolve(Buffer.concat(out))
    : reject(new Error(`${label} failed: ` + Buffer.concat(errs).toString().slice(-200))));
  ff.stdin.on('error', () => { /* ignore EPIPE */ });
  ff.stdin.write(input);
  ff.stdin.end();
});

const OPUS_OUT = ['-vn', '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-f', 'ogg', 'pipe:1'];

/**
 * Any audio (browser webm/opus, ogg/vorbis, mp3, m4a/mp4, wav…) → OGG/Opus mono 48 kHz: what WhatsApp
 * expects for a voice note. Reads from a pipe; inputs that need seeking (MP4 with the index at the end)
 * are retried from a temporary file that is deleted right after.
 */
export const transcodeToOggOpus = async (input: Buffer): Promise<Buffer> => {
  try {
    return await run(['-i', 'pipe:0', ...OPUS_OUT], input, 'ffmpeg');
  } catch (pipeErr) {
    const tmp = path.join(os.tmpdir(), `wa-audio-${randomUUID()}`);
    try {
      await fs.writeFile(tmp, input);
      return await run(['-i', tmp, ...OPUS_OUT], Buffer.alloc(0), 'ffmpeg');
    } catch {
      throw pipeErr;
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => { /* ignore */ });
    }
  }
};

/** Any audio → 16 kHz mono WAV — the friendliest input for speech-to-text. */
export const transcodeToWav = (input: Buffer): Promise<Buffer> =>
  run(['-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'], input, 'ffmpeg wav');

/** True when the bytes are an Ogg container whose first stream is Opus (no transcoding needed). */
export const isOggOpus = (buf: Buffer): boolean =>
  buf.length > 40 && buf.subarray(0, 4).toString('latin1') === 'OggS' && buf.subarray(28, 36).toString('latin1') === 'OpusHead';
