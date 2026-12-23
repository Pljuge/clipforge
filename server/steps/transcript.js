import fs from 'node:fs';

const CUE_TIME = /(\d{2}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[.,](\d{3})/;
const INLINE_TIME = /<(\d{2}):(\d{2}):(\d{2})\.(\d{3})>/;
const INLINE_TIME_G = new RegExp(INLINE_TIME.source, 'g');

const toSeconds = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

/**
 * Parse a WebVTT file into a flat, de-duplicated word stream.
 *
 * YouTube auto-captions are a rolling display format: each cue repeats the tail of
 * the previous cue as plain text, then appends new words carrying inline
 * `<00:00:01.234><c>word</c>` timings. Naively concatenating cues triples the
 * transcript. We keep only lines that carry inline timings (the genuinely new
 * content) and fall back to cue-level parsing for human-written subtitles, which
 * have no inline timings at all.
 */
export function parseVtt(vttText, { dedupeRepeats = true } = {}) {
  const cues = readCues(vttText);
  const hasWordTimings = cues.some((cue) => INLINE_TIME.test(cue.payload));

  const words = hasWordTimings
    ? wordsFromTimedCues(cues)
    : wordsFromPlainCues(cues, dedupeRepeats);
  return { words, segments: groupIntoSegments(words), hasWordTimings };
}

export function parseVttFile(filePath, options) {
  return parseVtt(fs.readFileSync(filePath, 'utf8'), options);
}

function readCues(text) {
  const blocks = text.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n');
    const headerIndex = lines.findIndex((line) => CUE_TIME.test(line));
    if (headerIndex === -1) continue;

    const m = lines[headerIndex].match(CUE_TIME);
    const start = toSeconds(m[1], m[2], m[3], m[4]);
    const end = toSeconds(m[5], m[6], m[7], m[8]);
    const body = lines.slice(headerIndex + 1);
    if (body.length === 0) continue;

    cues.push({ start, end, lines: body, payload: body.join('\n') });
  }

  return cues;
}

/** Auto-generated captions: mine the inline word timings. */
function wordsFromTimedCues(cues) {
  const words = [];
  let lastTime = -1;

  for (const cue of cues) {
    // Lines without inline timings are the rolling carry-over of earlier cues.
    const freshLines = cue.lines.filter((line) => INLINE_TIME.test(line));
    if (freshLines.length === 0) continue;

    for (const line of freshLines) {
      for (const { time, text } of splitByInlineTimings(line, cue.start)) {
        for (const token of text.split(/\s+/)) {
          const word = cleanToken(token);
          if (!word) continue;
          // Timings only ever move forward; anything else is a duplicate.
          if (time < lastTime - 0.01) continue;
          if (words.length > 0) {
            const prev = words[words.length - 1];
            if (Math.abs(prev.t - time) < 0.02 && prev.w === word) continue;
          }
          words.push({ t: time, w: word });
          lastTime = time;
        }
      }
    }
  }

  return assignDurations(words);
}

/**
 * Split a caption line at its inline timestamps. Text before the first timestamp
 * belongs to the cue's own start time.
 */
function splitByInlineTimings(line, cueStart) {
  const stripped = line.replace(/<\/?c[^>]*>/g, '');
  const pieces = [];
  let cursor = 0;
  let currentTime = cueStart;

  INLINE_TIME_G.lastIndex = 0;
  let match;
  while ((match = INLINE_TIME_G.exec(stripped)) !== null) {
    pieces.push({ time: currentTime, text: stripped.slice(cursor, match.index) });
    currentTime = toSeconds(match[1], match[2], match[3], match[4]);
    cursor = match.index + match[0].length;
  }
  pieces.push({ time: currentTime, text: stripped.slice(cursor) });

  return pieces.filter((piece) => piece.text.trim().length > 0);
}

/**
 * Human-written subtitles: one cue is one phrase; spread timings across its words.
 *
 * Whisper's word-level output is also this shape, but one word per cue - and there
 * the repeat check must be off, or a genuine "very very good" loses a word.
 */
function wordsFromPlainCues(cues, dedupeRepeats = true) {
  const words = [];
  let previousText = '';

  for (const cue of cues) {
    const text = cue.lines
      .join(' ')
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text || (dedupeRepeats && text === previousText)) continue;
    previousText = text;

    const tokens = text.split(' ').map(cleanToken).filter(Boolean);
    if (tokens.length === 0) continue;

    // Weight each word's slice of the cue by its length - closer to real speech
    // than an even split, and good enough for caption timing.
    const weights = tokens.map((token) => token.length + 1);
    const total = weights.reduce((a, b) => a + b, 0);
    const span = Math.max(0.2, cue.end - cue.start);

    let offset = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      words.push({ t: cue.start + (offset / total) * span, w: tokens[i] });
      offset += weights[i];
    }
  }

  return assignDurations(words);
}

function cleanToken(token) {
  return token
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
}

function assignDurations(words) {
  for (let i = 0; i < words.length; i += 1) {
    const next = words[i + 1];
    const gap = next ? next.t - words[i].t : 0.42;
    words[i].d = Math.min(1.4, Math.max(0.09, gap));
  }
  return words;
}

/**
 * Collapse the word stream into readable lines for the model: break on long
 * pauses, sentence endings, or when a line gets too long to be useful.
 */
function groupIntoSegments(words, { maxSeconds = 7, maxWords = 24, pause = 0.75 } = {}) {
  const segments = [];
  let current = null;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!current) {
      current = { start: word.t, end: word.t + word.d, words: [word.w] };
      continue;
    }

    const gap = word.t - current.end;
    const tooLong = word.t - current.start >= maxSeconds || current.words.length >= maxWords;
    const sentenceEnded = /[.!?]$/.test(current.words[current.words.length - 1]);

    if (gap > pause || tooLong || (sentenceEnded && current.words.length >= 6)) {
      segments.push(finishSegment(current));
      current = { start: word.t, end: word.t + word.d, words: [word.w] };
    } else {
      current.words.push(word.w);
      current.end = word.t + word.d;
    }
  }

  if (current) segments.push(finishSegment(current));
  return segments;
}

function finishSegment(segment) {
  return { start: segment.start, end: segment.end, text: segment.words.join(' ') };
}

/** Words falling inside a clip window, rebased so the clip starts at t=0. */
export function wordsInRange(words, start, end) {
  return words
    .filter((word) => word.t + word.d > start && word.t < end)
    .map((word) => ({
      w: word.w,
      t: Math.max(0, word.t - start),
      d: Math.min(word.d, end - Math.max(word.t, start)),
    }))
    .filter((word) => word.d > 0.02);
}
