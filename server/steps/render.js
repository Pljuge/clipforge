import fs from 'node:fs';
import path from 'node:path';
import { run } from '../util/proc.js';
import { FFMPEG } from '../util/bin.js';
import { assTime, slugify } from '../util/time.js';
import { wordsInRange } from './transcript.js';

const OUT_W = 1080;
const OUT_H = 1920;

/**
 * ASS colours are &HAABBGGRR - byte order is reversed from hex CSS.
 * Karaoke draws unsung text in SecondaryColour and repaints it PrimaryColour as
 * each word is spoken, which is exactly the highlight effect we want.
 */
const ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: ${OUT_W}
PlayResY: ${OUT_H}
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Pop,Arial Black,84,&H0022DDFF,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,7,4,2,70,70,470,1
Style: Plain,Arial Black,84,&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,7,4,2,70,70,470,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

/** Braces and backslashes are ASS override syntax, so they cannot survive raw. */
function escapeAss(text) {
  return text
    .replace(/\\/g, '/')
    .replace(/[{}]/g, '')
    .replace(/\r?\n/g, ' ');
}

/**
 * Group words into caption lines. Arial Black is wide, so a line is capped by
 * character count as well as word count - three long words overflow 1080px and
 * libass will happily clip them off both edges.
 */
function groupWords(words, wordsPerLine, maxChars) {
  const groups = [];
  let current = [];
  let chars = 0;

  for (const word of words) {
    const cost = word.w.length + (current.length ? 1 : 0);
    if (current.length > 0 && (current.length >= wordsPerLine || chars + cost > maxChars)) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(word);
    chars += current.length === 1 ? word.w.length : cost;
  }

  if (current.length) groups.push(current);
  return groups;
}

/**
 * Build a karaoke caption track for one clip. Words arrive already rebased to the
 * clip's own timeline.
 */
export function buildAss(
  words,
  { style = 'karaoke', uppercase = true, wordsPerLine = 3, maxChars = 18 } = {},
) {
  const lines = [ASS_HEADER];
  const styleName = style === 'karaoke' ? 'Pop' : 'Plain';

  for (const group of groupWords(words, wordsPerLine, maxChars)) {
    if (group.length === 0) continue;

    const start = group[0].t;
    const last = group[group.length - 1];
    const end = Math.max(start + 0.3, last.t + last.d);

    const text = group
      .map((word, index) => {
        const raw = uppercase ? word.w.toUpperCase() : word.w;
        const safe = escapeAss(raw);
        if (style !== 'karaoke') return safe;
        // Karaoke durations are centiseconds; stretch the last word to the line end
        // so the highlight does not finish early.
        const next = group[index + 1];
        const span = next ? next.t - word.t : end - word.t;
        const cs = Math.max(1, Math.round(span * 100));
        return `{\\k${cs}}${safe}`;
      })
      .join(' ');

    lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},${styleName},,0,0,0,,${text}`);
  }

  return lines.join('\n') + '\n';
}

/**
 * Crop box for a centred 9:16 window. Computed as integers rather than as an
 * ffmpeg expression so nothing has to survive filtergraph escaping.
 */
export function cropBox(width, height) {
  let cropW = Math.min(width, Math.round((height * 9) / 16));
  let cropH = Math.min(height, Math.round((width * 16) / 9));
  cropW -= cropW % 2;
  cropH -= cropH % 2;
  const x = Math.max(0, Math.round((width - cropW) / 2));
  const y = Math.max(0, Math.round((height - cropH) / 2));
  return { cropW, cropH, x, y };
}

export function buildFilter({ layout, source, captionFile }) {
  const chain = [];

  if (layout === 'blur') {
    // Video fitted whole inside a blurred, zoomed copy of itself.
    chain.push('[0:v]split=2[bg][fg]');
    chain.push(
      `[bg]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${OUT_H},gblur=sigma=42[bgb]`,
    );
    chain.push(`[fg]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease:flags=lanczos[fgs]`);
    chain.push('[bgb][fgs]overlay=(W-w)/2:(H-h)/2:shortest=1,setsar=1,fps=30[base]');
  } else {
    const { cropW, cropH, x, y } = cropBox(source.width, source.height);
    chain.push(
      `[0:v]crop=${cropW}:${cropH}:${x}:${y},scale=${OUT_W}:${OUT_H}:flags=lanczos,setsar=1,fps=30[base]`,
    );
  }

  if (captionFile) {
    chain.push(`[base]ass=${captionFile}[vout]`);
  } else {
    chain.push('[base]null[vout]');
  }

  return chain.join(';');
}

/**
 * Cut, reframe, caption, and encode one clip.
 *
 * ffmpeg runs with cwd set to the output directory so the caption filename can be
 * passed bare - Windows drive letters and backslashes are not escapable inside an
 * ffmpeg filtergraph argument.
 */
export async function renderClip({
  clip,
  index,
  mediaPath,
  words,
  source,
  outputDir,
  layout = 'crop',
  captionStyle = 'karaoke',
  uppercase = true,
  onLog,
}) {
  fs.mkdirSync(outputDir, { recursive: true });

  const number = String(index + 1).padStart(2, '0');
  const baseName = `${number}-${slugify(clip.title)}`;
  const fileName = `${baseName}.mp4`;
  const duration = clip.end - clip.start;

  let captionFile = null;
  if (captionStyle !== 'none') {
    const clipWords = wordsInRange(words, clip.start, clip.end);
    if (clipWords.length > 0) {
      captionFile = `${baseName}.ass`;
      fs.writeFileSync(
        path.join(outputDir, captionFile),
        buildAss(clipWords, { style: captionStyle, uppercase }),
        'utf8',
      );
    }
  }

  const args = [
    '-y',
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'error',
    '-ss', clip.start.toFixed(3),
    '-i', mediaPath,
    '-t', duration.toFixed(3),
    '-filter_complex', buildFilter({ layout, source, captionFile }),
    '-map', '[vout]',
    '-map', '0:a?',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '160k',
    '-ar', '48000',
    '-movflags', '+faststart',
    fileName,
  ];

  await run(FFMPEG, args, { cwd: outputDir, label: `ffmpeg (clip ${number})` });

  if (captionFile) fs.rmSync(path.join(outputDir, captionFile), { force: true });
  if (onLog) onLog(`Rendered ${fileName}`);

  const stats = fs.statSync(path.join(outputDir, fileName));
  return { fileName, bytes: stats.size, duration };
}
