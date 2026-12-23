#!/usr/bin/env node
/**
 * Studies one specific channel.
 *
 *   node analyst/study.js @SomeChannel
 *   node analyst/study.js https://www.youtube.com/@SomeChannel/shorts
 *
 * Pulls that channel's recent Shorts with their view counts, then measures the
 * things a title can actually be changed to match: length, hashtags, emoji,
 * whether a person is named, how it opens, how long the clips run. It compares
 * the channel's hits against its own misses, which is the only comparison that
 * controls for audience size - a rival's million views tell you nothing on their
 * own, but the gap between their best and worst video does.
 *
 * No model. Arithmetic over the YouTube Data API, about 5 quota units.
 *
 * Writes data/analyst/STUDY-<handle>.md.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessToken } from '../publisher/youtube.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'analyst');
const API = 'https://www.googleapis.com/youtube/v3';

/** Shorts are three minutes or less. */
const MAX_SHORT_SECONDS = 180;

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/u;

const input = process.argv[2];
if (!input) {
  console.error('Which channel? e.g. node analyst/study.js @SomeChannel');
  process.exit(1);
}

/** Accepts @handle, a bare name, or any youtube.com URL containing one. */
function parseHandle(value) {
  const fromUrl = value.match(/youtube\.com\/@([^/?#]+)/i);
  if (fromUrl) return `@${fromUrl[1]}`;
  const id = value.match(/youtube\.com\/channel\/([^/?#]+)/i);
  if (id) return { channelId: id[1] };
  return value.startsWith('@') ? value : `@${value}`;
}

const token = await accessToken();

async function get(pathname) {
  const response = await fetch(`${API}/${pathname}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `HTTP ${response.status}`);
  return data;
}

async function resolveChannel(target) {
  if (typeof target === 'object') {
    const data = await get(`channels?part=snippet,statistics,contentDetails&id=${target.channelId}`);
    return data.items?.[0];
  }

  // forHandle is the cheap, exact route. Older API deployments lack it, so fall
  // back to search - 100 units, but only when the direct lookup finds nothing.
  const direct = await get(
    `channels?part=snippet,statistics,contentDetails&forHandle=${encodeURIComponent(target)}`,
  ).catch(() => null);
  if (direct?.items?.length) return direct.items[0];

  const found = await get(
    `search?part=snippet&type=channel&maxResults=1&q=${encodeURIComponent(target.replace('@', ''))}`,
  );
  const id = found.items?.[0]?.id?.channelId;
  if (!id) return null;
  const data = await get(`channels?part=snippet,statistics,contentDetails&id=${id}`);
  return data.items?.[0];
}

const channel = await resolveChannel(parseHandle(input));
if (!channel) {
  console.error(`Could not find a channel for "${input}".`);
  process.exit(1);
}

const uploads = channel.contentDetails?.relatedPlaylists?.uploads;
if (!uploads) {
  console.error('That channel exposes no uploads playlist.');
  process.exit(1);
}

// Walk the uploads playlist, newest first, up to 200 videos.
const ids = [];
let pageToken = '';
for (let page = 0; page < 4; page += 1) {
  const data = await get(
    `playlistItems?part=contentDetails&playlistId=${uploads}&maxResults=50` +
      (pageToken ? `&pageToken=${pageToken}` : ''),
  );
  for (const item of data.items || []) ids.push(item.contentDetails.videoId);
  pageToken = data.nextPageToken || '';
  if (!pageToken) break;
}

const videos = [];
for (let i = 0; i < ids.length; i += 50) {
  const data = await get(
    `videos?part=snippet,statistics,contentDetails&id=${ids.slice(i, i + 50).join(',')}`,
  );
  for (const video of data.items || []) {
    const seconds = isoDurationToSeconds(video.contentDetails.duration);
    if (seconds > MAX_SHORT_SECONDS) continue;
    videos.push({
      id: video.id,
      title: video.snippet.title,
      description: video.snippet.description || '',
      tags: video.snippet.tags || [],
      seconds,
      views: Number(video.statistics.viewCount || 0),
      likes: Number(video.statistics.likeCount || 0),
      comments: Number(video.statistics.commentCount || 0),
    });
  }
}

if (!videos.length) {
  console.error('No Shorts found on that channel.');
  process.exit(1);
}

videos.sort((a, b) => b.views - a.views);
fs.mkdirSync(DIR, { recursive: true });
const handle = channel.snippet.customUrl || channel.snippet.title.replace(/\W+/g, '');
const file = path.join(DIR, `STUDY-${handle.replace('@', '')}.md`);
fs.writeFileSync(file, render(channel, videos), 'utf8');

console.log(`Studied ${channel.snippet.title}: ${videos.length} Shorts measured.`);
console.log(`Wrote ${file}`);

/* ---------- measurement ---------- */

function isoDurationToSeconds(iso) {
  const m = String(iso).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

/** The measurable traits of a title, so hits and misses can be compared. */
function profile(list) {
  if (!list.length) return null;
  const pct = (n) => Math.round((n / list.length) * 100);
  const avg = (pick) => Math.round(list.reduce((sum, v) => sum + pick(v), 0) / list.length);

  return {
    count: list.length,
    medianViews: median(list.map((v) => v.views)),
    titleChars: avg((v) => v.title.length),
    titleWords: avg((v) => v.title.trim().split(/\s+/).length),
    seconds: avg((v) => v.seconds),
    hashtagInTitle: pct(list.filter((v) => v.title.includes('#')).length),
    emojiInTitle: pct(list.filter((v) => EMOJI.test(v.title)).length),
    quotesInTitle: pct(list.filter((v) => /["“”']/.test(v.title)).length),
    allCapsWord: pct(list.filter((v) => /\b[A-Z]{3,}\b/.test(v.title)).length),
    endsInQuestion: pct(list.filter((v) => v.title.trim().endsWith('?')).length),
    descriptionChars: avg((v) => v.description.length),
    hashtagsInDescription: avg((v) => (v.description.match(/#/g) || []).length),
    usesTags: pct(list.filter((v) => v.tags.length > 0).length),
  };
}

function median(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Words that open their titles, which is the slot a scroller reads first. */
function openers(list, take = 8) {
  const counts = new Map();
  for (const video of list) {
    const first = video.title.trim().split(/\s+/)[0]?.replace(/[^\w']/g, '').toLowerCase();
    if (first) counts.set(first, (counts.get(first) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, take);
}

function render(channel, videos) {
  const third = Math.max(1, Math.floor(videos.length / 3));
  const hits = videos.slice(0, third);
  const misses = videos.slice(-third);
  const all = profile(videos);
  const hit = profile(hits);
  const miss = profile(misses);

  const row = (label, key, suffix = '') =>
    `| ${label} | ${hit[key]}${suffix} | ${miss[key]}${suffix} | ${all[key]}${suffix} |`;

  const lines = [];
  lines.push(`# Study: ${channel.snippet.title}`, '');
  lines.push(
    `_${Number(channel.statistics.subscriberCount || 0).toLocaleString()} subscribers, ` +
      `${Number(channel.statistics.videoCount || 0).toLocaleString()} videos. ` +
      `${videos.length} Shorts measured, ${new Date().toISOString().slice(0, 10)}._`,
    '',
  );
  lines.push(
    'Their top third is compared against their own bottom third. That controls for',
    'audience size: what separates their hits from their misses is a property of the',
    'titles, not of how many subscribers they have.',
    '',
  );

  lines.push('## Their hits vs their misses', '');
  lines.push('| | Top third | Bottom third | All |', '|---|---|---|---|');
  lines.push(`| Median views | ${hit.medianViews.toLocaleString()} | ${miss.medianViews.toLocaleString()} | ${all.medianViews.toLocaleString()} |`);
  lines.push(row('Title length', 'titleChars', ' chars'));
  lines.push(row('Title words', 'titleWords'));
  lines.push(row('Clip length', 'seconds', 's'));
  lines.push(row('Hashtag in title', 'hashtagInTitle', '%'));
  lines.push(row('Emoji in title', 'emojiInTitle', '%'));
  lines.push(row('Quotes in title', 'quotesInTitle', '%'));
  lines.push(row('ALLCAPS word', 'allCapsWord', '%'));
  lines.push(row('Ends in "?"', 'endsInQuestion', '%'));
  lines.push(row('Description length', 'descriptionChars', ' chars'));
  lines.push(row('Hashtags in description', 'hashtagsInDescription'));
  lines.push(row('Has tags set', 'usesTags', '%'));
  lines.push('');

  lines.push('## Their 12 best', '');
  for (const video of videos.slice(0, 12)) {
    lines.push(`- **${video.views.toLocaleString()}** · ${video.seconds}s · "${video.title}"`);
  }
  lines.push('');

  lines.push('## Their 6 worst', '');
  for (const video of videos.slice(-6).reverse()) {
    lines.push(`- ${video.views.toLocaleString()} · ${video.seconds}s · "${video.title}"`);
  }
  lines.push('');

  lines.push('## How their titles open', '');
  lines.push(`Top third: ${openers(hits).map(([w, n]) => `${w} (${n})`).join(', ')}`);
  lines.push('');
  lines.push(`All: ${openers(videos).map(([w, n]) => `${w} (${n})`).join(', ')}`);
  lines.push('');

  const sample = videos[0];
  lines.push('## A full example, their best performer', '');
  lines.push('```');
  lines.push(`TITLE: ${sample.title}`);
  lines.push(`LENGTH: ${sample.seconds}s   VIEWS: ${sample.views.toLocaleString()}`);
  lines.push('DESCRIPTION:');
  lines.push(sample.description.slice(0, 600) || '(empty)');
  lines.push(`TAGS: ${sample.tags.length ? sample.tags.join(', ') : '(none visible)'}`);
  lines.push('```');

  return lines.join('\n') + '\n';
}
