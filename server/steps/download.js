import fs from 'node:fs';
import path from 'node:path';
import { run } from '../util/proc.js';
import { YT_DLP, FFMPEG_DIR, FFPROBE } from '../util/bin.js';

/**
 * Cookies are OPT-IN, never auto-detected from a file on disk.
 *
 * Passing a signed-in cookie jar makes yt-dlp take a
 * stricter extraction path that fails on ordinary public videos ("The page needs
 * to be reloaded"), while the same video works fine anonymously. Auto-enabling
 * cookies because a file happened to exist therefore broke every download, not
 * just the age-restricted ones. Turn them on deliberately, per install.
 */
export function cookieArgs() {
  const file = process.env.YTDLP_COOKIES_FILE;
  if (file && fs.existsSync(file)) return ['--cookies', file];

  const browser = process.env.YTDLP_COOKIES_FROM_BROWSER;
  if (browser) return ['--cookies-from-browser', browser];

  return [];
}

export function cookieStatus() {
  const file = process.env.YTDLP_COOKIES_FILE;
  if (file) {
    if (!fs.existsSync(file)) {
      return { ready: false, source: 'file', detail: `YTDLP_COOKIES_FILE points at a missing file: ${file}` };
    }
    const days = Math.floor((Date.now() - fs.statSync(file).mtimeMs) / 86_400_000);
    return { ready: true, source: 'file', detail: `cookie file (${days} day${days === 1 ? '' : 's'} old)` };
  }
  if (process.env.YTDLP_COOKIES_FROM_BROWSER) {
    return {
      ready: true,
      source: 'browser',
      detail: `${process.env.YTDLP_COOKIES_FROM_BROWSER} (needs the browser closed)`,
    };
  }
  return { ready: false, source: 'none', detail: 'off (recommended - cookies break ordinary videos)' };
}

const COMMON = ['--no-playlist', '--no-warnings', '--ignore-config'];

/**
 * yt-dlp's own age-gate message tells the user to read two wiki pages. Replace it
 * with the one action that actually applies here.
 */
export function friendlyError(error) {
  const text = String(error.message || error);

  // Must come before the age checks: both messages open with "Sign in to confirm".
  if (/not a bot/i.test(text)) {
    return new Error('YouTube is asking ClipForge to prove it is not a bot. Try again in a few minutes.');
  }

  // Signing in does not fix this one. YouTube withholds every media format until
  // the Google account itself has passed age verification (ID or card), so no
  // cookie jar helps - only verifying the account, or using a different video.
  if (/only available on YouTube|requiring account age.?verification/i.test(text)) {
    return new Error(
      'This video is age-restricted and YouTube requires the signed-in account to be age-verified ' +
        '(Google asks for ID or a card). Cookies alone will not unlock it - YouTube returns no video ' +
        'formats at all. Verify the account at myaccount.google.com, or use a different video.',
    );
  }
  if (/confirm your age|age.?restricted|Sign in to confirm/i.test(text)) {
    return new Error(
      'This video is age-restricted, so YouTube requires a signed-in session. See the README section ' +
        'on age-restricted videos - note that cookies also break ordinary videos, so they are opt-in.',
    );
  }
  return error;
}

/**
 * Fetch metadata without downloading anything. Cheap, and it lets us fail fast
 * on links that have no usable captions before spending time on the video.
 */
export async function probeSource(url) {
  let stdout;
  try {
    ({ stdout } = await run(YT_DLP, [...COMMON, ...cookieArgs(), '--dump-single-json', url], {
      label: 'yt-dlp (metadata)',
    }));
  } catch (error) {
    throw friendlyError(error);
  }

  const info = JSON.parse(stdout);
  const auto = Object.keys(info.automatic_captions || {});
  const manual = Object.keys(info.subtitles || {});
  const isEnglish = (code) => code === 'en' || code.startsWith('en-') || code.startsWith('en.');

  return {
    id: info.id,
    title: info.title || 'Untitled',
    uploader: info.uploader || info.channel || '',
    duration: Number(info.duration) || 0,
    thumbnail: info.thumbnail || '',
    webpageUrl: info.webpage_url || url,
    extractor: info.extractor_key || info.extractor || '',
    manualCaptions: manual.filter(isEnglish),
    autoCaptions: auto.filter(isEnglish),
  };
}

/**
 * Download the video plus whatever English captions exist, into `dir`.
 * Returns paths to the media file and the best caption track.
 */
export async function downloadMedia({ url, dir, maxHeight = 1080, onProgress, onLog }) {
  fs.mkdirSync(dir, { recursive: true });

  const args = [
    ...COMMON,
    ...cookieArgs(),
    '--newline',
    '-f',
    `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/bv*+ba/b`,
    '--merge-output-format',
    'mp4',
    '--write-subs',
    '--write-auto-subs',
    // Only the genuine English tracks. A glob like `en.*` also matches YouTube's
    // machine-translated `en-de`, `en-fr`, ... variants - dozens of extra requests
    // that reliably trip a 429.
    '--sub-langs',
    'en,en-orig',
    '--sub-format',
    'vtt/best',
    '--convert-subs',
    'vtt',
    '--retries',
    '3',
    '--fragment-retries',
    '5',
    '-o',
    'source.%(ext)s',
    url,
  ];

  if (FFMPEG_DIR) args.push('--ffmpeg-location', FFMPEG_DIR);

  let lastPct = -1;
  try {
    await run(YT_DLP, args, {
      cwd: dir,
      label: 'yt-dlp (download)',
      onStdout: (text) => {
        for (const line of text.split('\n')) {
          const match = line.match(/\[download\]\s+([\d.]+)%/);
          if (match) {
            const pct = Math.floor(Number(match[1]));
            if (pct !== lastPct && pct % 5 === 0) {
              lastPct = pct;
              if (onProgress) onProgress(pct);
            }
          } else if (line.trim() && onLog) {
            onLog(line.trim());
          }
        }
      },
    });
  } catch (error) {
    // yt-dlp exits non-zero if *any* requested track fails, including an optional
    // subtitle. If we still got a video and a caption file, that is a warning.
    const salvaged = fs.readdirSync(dir);
    const haveMedia = salvaged.some((f) => /^source\.(mp4|mkv|webm|mov|m4v)$/i.test(f));
    const haveSubs = salvaged.some((f) => f.toLowerCase().endsWith('.vtt'));
    if (!haveMedia || !haveSubs) throw friendlyError(error);
    if (onLog) onLog(`yt-dlp reported an error but the video and captions arrived: ${firstLine(error)}`);
  }

  const files = fs.readdirSync(dir);
  const media = files.find((f) => /^source\.(mp4|mkv|webm|mov|m4v)$/i.test(f));
  if (!media) {
    throw new Error(
      `yt-dlp finished but produced no video file. Files in work dir: ${files.join(', ') || '(none)'}`,
    );
  }

  return {
    mediaPath: path.join(dir, media),
    captionPath: pickCaptionFile(dir, files),
  };
}

function firstLine(error) {
  return String(error.message || error).split('\n').find((line) => line.includes('ERROR')) || 'see log';
}

/**
 * Prefer human-written captions over auto-generated, and plain `en` over regional
 * variants. yt-dlp marks auto-generated English as `en-orig` or plain `en`, so we
 * rank by filename and let the parser detect word timings for real.
 */
function pickCaptionFile(dir, files) {
  const vtts = files.filter((f) => f.toLowerCase().endsWith('.vtt'));
  if (vtts.length === 0) return null;

  const rank = (name) => {
    const lower = name.toLowerCase();
    if (/\.en\.vtt$/.test(lower)) return 0;
    if (/\.en-orig\.vtt$/.test(lower)) return 1;
    if (/\.en-us\.vtt$/.test(lower)) return 2;
    if (/\.en[-.]/.test(lower)) return 3;
    return 9;
  };

  vtts.sort((a, b) => rank(a) - rank(b) || a.length - b.length);
  return path.join(dir, vtts[0]);
}

/** Exact pixel dimensions, so crop boxes can be computed as numbers. */
export async function probeVideoStream(mediaPath) {
  const { stdout } = await run(
    FFPROBE,
    [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-show_entries', 'format=duration',
      '-of', 'json',
      mediaPath,
    ],
    { label: 'ffprobe' },
  );

  const data = JSON.parse(stdout);
  const stream = (data.streams || [])[0] || {};
  return {
    width: Number(stream.width) || 0,
    height: Number(stream.height) || 0,
    duration: Number(data.format?.duration) || 0,
  };
}
