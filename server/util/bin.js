import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

const require = createRequire(import.meta.url);

export const FFMPEG = ffmpegStatic;
export const FFPROBE = ffprobeStatic.path;

// ffmpeg-static keeps the binary in its package root. yt-dlp needs a *directory*
// to look in when it merges separate video/audio streams.
export const FFMPEG_DIR = FFMPEG ? path.dirname(FFMPEG) : null;

// We use youtube-dl-exec purely as a delivery mechanism for the yt-dlp binary and
// drive it with our own spawn, so we can parse download progress as it happens.
const ytdlpRoot = path.dirname(require.resolve('youtube-dl-exec/package.json'));
export const YT_DLP = path.join(
  ytdlpRoot,
  'bin',
  process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp',
);

export function checkBinaries() {
  const missing = [];
  for (const [name, p] of [['ffmpeg', FFMPEG], ['ffprobe', FFPROBE], ['yt-dlp', YT_DLP]]) {
    if (!p || !fs.existsSync(p)) missing.push(name);
  }
  return { ok: missing.length === 0, missing, ffmpeg: FFMPEG, ffprobe: FFPROBE, ytdlp: YT_DLP };
}
