import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { run } from '../util/proc.js';
import { FFMPEG } from '../util/bin.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WHISPER_DIR = path.join(ROOT, 'tools', 'whisper');

export const MODEL_NAME = process.env.WHISPER_MODEL || 'small.en';

const BINARY =
  process.env.WHISPER_BIN ||
  (process.platform === 'win32'
    ? path.join(WHISPER_DIR, 'Release', 'whisper-cli.exe')
    : path.join(WHISPER_DIR, 'whisper-cli'));
const MODEL = path.join(WHISPER_DIR, 'models', `ggml-${MODEL_NAME}.bin`);

/**
 * Runs on the CPU: small.en measures around 9x realtime on a 6-core desktop.
 * Leave a couple of threads free so the machine stays usable meanwhile.
 */
const THREADS = Number(process.env.WHISPER_THREADS) || Math.max(2, os.cpus().length - 2);

export function status() {
  const hasBinary = fs.existsSync(BINARY);
  const hasModel = fs.existsSync(MODEL);
  return {
    ready: hasBinary && hasModel,
    model: MODEL_NAME,
    threads: THREADS,
    detail: !hasBinary
      ? 'not installed (optional - only needed for videos without captions)'
      : !hasModel
        ? `model ggml-${MODEL_NAME}.bin missing from tools/whisper/models`
        : `${MODEL_NAME} on CPU, ${THREADS} threads`,
  };
}

/**
 * Transcribe a video's audio to a word-level WebVTT file.
 *
 * Output is one word per cue, which gives the renderer true per-word timings for
 * karaoke captions - the same fidelity as YouTube's auto-captions, without the
 * profanity masking.
 */
export async function transcribe({ mediaPath, workDir, onProgress, onLog }) {
  const state = status();
  if (!state.ready) throw new Error(`Speech-to-text is not set up: ${state.detail}`);

  const audioPath = path.join(workDir, 'audio.wav');
  const outputPrefix = path.join(workDir, 'whisper');

  // Whisper wants 16 kHz mono PCM; anything else it resamples internally anyway.
  if (onLog) onLog('Extracting audio for transcription');
  await run(
    FFMPEG,
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', mediaPath,
     '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', audioPath],
    { label: 'ffmpeg (audio extract)' },
  );

  if (onLog) onLog(`Transcribing with whisper ${MODEL_NAME} on ${THREADS} CPU threads`);

  let lastPct = -1;
  await run(
    BINARY,
    [
      '-m', MODEL,
      '-f', audioPath,
      '-t', String(THREADS),
      '-l', 'en',
      '--output-vtt',
      // One word per cue, split on word boundaries rather than tokens.
      '--max-len', '1',
      '--split-on-word',
      '--print-progress',
      '-of', outputPrefix,
    ],
    {
      label: 'whisper-cli',
      onStderr: (text) => {
        const match = /progress\s*=\s*(\d+)%/.exec(text);
        if (!match) return;
        const pct = Number(match[1]);
        if (pct !== lastPct && pct % 5 === 0) {
          lastPct = pct;
          if (onProgress) onProgress(pct);
        }
      },
    },
  );

  const vttPath = `${outputPrefix}.vtt`;
  if (!fs.existsSync(vttPath)) {
    throw new Error('whisper finished but produced no transcript file.');
  }

  // The wav is large and nothing downstream needs it.
  fs.rmSync(audioPath, { force: true });

  return vttPath;
}
