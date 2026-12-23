import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseVtt, wordsInRange } from '../server/steps/transcript.js';
import { sanitizeClips } from '../server/steps/analyze.js';
import { analyze as heuristic } from '../server/steps/providers/heuristic.js';
import { buildAss, cropBox, renderClip } from '../server/steps/render.js';
import { friendlyError, probeVideoStream } from '../server/steps/download.js';
import { isReady } from '../server/publish-queue.js';
import { checkBinaries, FFMPEG } from '../server/util/bin.js';
import { run } from '../server/util/proc.js';

const words = (vtt, options) => parseVtt(vtt, options).words.map((word) => word.w).join(' ');

test('rolling auto-captions are de-duplicated and keep word timings', () => {
  const vtt = `WEBVTT

00:00:00.080 --> 00:00:03.229
the<00:00:00.719><c> biggest</c><00:00:01.040><c> mistake</c>

00:00:03.229 --> 00:00:03.239
the biggest mistake

00:00:03.239 --> 00:00:05.909
the biggest mistake
is<00:00:03.600><c> waiting</c>
`;
  const parsed = parseVtt(vtt);
  assert.equal(parsed.hasWordTimings, true);
  assert.equal(words(vtt), 'the biggest mistake is waiting');
  assert.equal(parsed.words[4].t, 3.6);
});

test('word-per-cue transcripts keep genuine repeats', () => {
  const vtt = `WEBVTT

00:00:00.000 --> 00:00:00.500
very

00:00:00.500 --> 00:00:01.000
very

00:00:01.000 --> 00:00:01.500
good
`;
  assert.equal(words(vtt, { dedupeRepeats: false }), 'very very good');
});

test('caption words are rebased to the start of the clip', () => {
  const inRange = wordsInRange([{ w: 'before', t: 1, d: 0.5 }, { w: 'inside', t: 11, d: 0.5 }], 10, 20);
  assert.deepEqual(inRange, [{ w: 'inside', t: 1, d: 0.5 }]);
});

// Forty five-second sentences.
const segments = Array.from({ length: 40 }, (_, i) => ({
  start: i * 5,
  end: i * 5 + 5,
  text: `Sentence number ${i} makes a complete point about topic ${i}.`,
}));
const clip = (start_seconds, end_seconds, score) => ({ start_seconds, end_seconds, score, title: `${score}` });

test('bad model output cannot reach the renderer', () => {
  const kept = sanitizeClips(
    [clip(10, 45, 80), clip(20, 50, 70), clip(90, 60, 99), clip(NaN, 80, 99), clip(170, 900, 60)],
    { duration: 200, count: 6, segments },
  );
  assert.deepEqual(kept.map((c) => c.score), [80, 60], 'overlapping, backwards and NaN clips are dropped');
  assert.ok(kept.every((c) => c.end <= 200 && c.end - c.start >= 18));
});

test('a clip that starts mid-sentence is pulled back to the start of it', () => {
  const [kept] = sanitizeClips([clip(52.5, 90, 80)], { duration: 200, count: 1, segments });
  assert.equal(kept.start, 50);
});

test('heuristic analyzer returns the requested number of separate clips', async () => {
  const clips = await heuristic({ segments, meta: {}, count: 3 });
  assert.equal(clips.length, 3);
  const sorted = [...clips].sort((a, b) => a.start_seconds - b.start_seconds);
  for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].start_seconds >= sorted[i - 1].end_seconds);
});

test('caption text cannot inject ASS formatting', () => {
  const line = buildAss([{ w: '{\\b1}hi', t: 0, d: 1 }]).split('\n').find((l) => l.startsWith('Dialogue'));
  assert.ok(line.endsWith('{\\k100}/B1HI'));
});

test('crop box is a centred 9:16 window', () => {
  assert.deepEqual(cropBox(1920, 1080), { cropW: 608, cropH: 1080, x: 656, y: 0 });
  assert.deepEqual(cropBox(1080, 1920), { cropW: 1080, cropH: 1920, x: 0, y: 0 });
});

test('YouTube bot check is not reported as an age restriction', () => {
  assert.match(friendlyError(new Error("Sign in to confirm you’re not a bot")).message, /not a bot/);
  assert.match(friendlyError(new Error('Sign in to confirm your age')).message, /age-restricted/);
});

test('the publisher may only take a clip that was both downloaded and upvoted', () => {
  assert.equal(isReady({ downloadedAt: 1, rating: 'up' }), true);
  assert.equal(isReady({ downloadedAt: 1, rating: null }), false);
  assert.equal(isReady({ downloadedAt: 1, rating: 'down' }), false);
  assert.equal(isReady({ downloadedAt: null, rating: 'up' }), false);
});

test('ffmpeg renders a captioned 1080x1920 clip', async () => {
  assert.deepEqual(checkBinaries().missing, []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-'));
  try {
    const mediaPath = path.join(dir, 'source.mp4');
    await run(FFMPEG, [
      '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4',
      '-f', 'lavfi', '-i', 'sine=duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mediaPath,
    ]);
    for (const layout of ['crop', 'blur']) {
      const outputDir = path.join(dir, layout);
      const { fileName } = await renderClip({
        clip: { start: 1, end: 3, title: 'Smoke test' },
        index: 0,
        mediaPath,
        words: [{ w: 'hello', t: 1, d: 1 }, { w: 'world', t: 2, d: 1 }],
        source: await probeVideoStream(mediaPath),
        outputDir,
        layout,
      });
      const { width, height, duration } = await probeVideoStream(path.join(outputDir, fileName));
      assert.deepEqual([width, height], [1080, 1920]);
      assert.ok(Math.abs(duration - 2) < 0.2, `duration ${duration}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
