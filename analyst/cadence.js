#!/usr/bin/env node
/**
 * Upload cadence: all at once, or spaced out?
 *
 *   node analyst/cadence.js @SomeChannel
 *
 * Two questions, both answerable from data rather than folklore:
 *
 *   1. What does a channel that is winning in this niche actually DO? Uploads
 *      per active day, and the gap between consecutive uploads.
 *   2. Does bursting hurt US? Our own clips are grouped into the bursts they
 *      were published in, then compared by position within the burst. If the
 *      fifth clip of a batch reliably does worse than the first, spacing them
 *      out is worth something. If it does not, it is not.
 *
 * Point 2 is the one that matters, because it is measured on this channel
 * rather than borrowed from another one.
 */
import 'dotenv/config';
import { accessToken } from '../publisher/youtube.js';
import * as log from '../publisher/log.js';

const API = 'https://www.googleapis.com/youtube/v3';
const target = process.argv[2];
if (!target) {
  console.error('Which channel should this compare against? e.g. node analyst/cadence.js @SomeChannel');
  process.exit(1);
}

/** Uploads in the same burst if they land within this many minutes of each other. */
const BURST_GAP_MINUTES = 90;

const token = await accessToken();
const get = async (path) => {
  const r = await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`);
  return j;
};

const median = (nums) => {
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/* ---------- 1. what the rival does ---------- */

console.log(`\n=== Cadence ===\n`);
console.log(`## What ${target} actually does\n`);

try {
  const handle = target.startsWith('@') ? target : `@${target}`;
  const ch = await get(`channels?part=contentDetails,statistics&forHandle=${encodeURIComponent(handle)}`);
  const uploads = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error('no uploads playlist');

  const dates = [];
  let page = '';
  for (let i = 0; i < 4; i += 1) {
    const data = await get(
      `playlistItems?part=contentDetails&playlistId=${uploads}&maxResults=50${page ? `&pageToken=${page}` : ''}`,
    );
    for (const item of data.items || []) dates.push(new Date(item.contentDetails.videoPublishedAt));
    page = data.nextPageToken || '';
    if (!page) break;
  }

  dates.sort((a, b) => b - a);
  const byDay = new Map();
  for (const d of dates) {
    const key = d.toISOString().slice(0, 10);
    byDay.set(key, (byDay.get(key) || 0) + 1);
  }

  const perDay = [...byDay.values()];
  const gaps = [];
  for (let i = 0; i < dates.length - 1; i += 1) {
    gaps.push((dates[i] - dates[i + 1]) / 36e5);
  }

  const spanDays = (dates[0] - dates[dates.length - 1]) / 864e5;
  console.log(`  ${dates.length} uploads across ${Math.round(spanDays)} days`);
  console.log(`  active days             ${byDay.size}`);
  console.log(`  uploads per active day  median ${median(perDay)}, max ${Math.max(...perDay)}`);
  console.log(`  gap between uploads     median ${median(gaps).toFixed(1)}h`);
  const sameHour = gaps.filter((g) => g < 1).length;
  console.log(`  posted within 1h of the previous  ${sameHour} of ${gaps.length} (${Math.round(sameHour / gaps.length * 100)}%)`);
} catch (error) {
  console.log(`  could not read: ${error.message}`);
}

/* ---------- 2. does bursting hurt us ---------- */

console.log(`\n## Does bursting hurt this channel\n`);

const mine = [];
for (const entry of log.all()) {
  const v = await get(`videos?part=snippet,statistics&id=${entry.videoId}`);
  const item = v.items?.[0];
  if (!item) continue;
  mine.push({
    id: item.id,
    at: new Date(item.snippet.publishedAt),
    views: Number(item.statistics?.viewCount || 0),
    title: item.snippet.title,
  });
}

mine.sort((a, b) => a.at - b.at);

// Group into bursts.
const bursts = [];
for (const video of mine) {
  const last = bursts[bursts.length - 1];
  if (last && (video.at - last[last.length - 1].at) / 6e4 <= BURST_GAP_MINUTES) last.push(video);
  else bursts.push([video]);
}

console.log(`  ${mine.length} videos in ${bursts.length} bursts\n`);
console.log('  burst                  size   views by position in burst');
for (const burst of bursts) {
  const when = burst[0].at.toISOString().slice(5, 16).replace('T', ' ');
  console.log(`  ${when}          ${String(burst.length).padStart(2)}   ${burst.map((v) => v.views).join(', ')}`);
}

// Views by position, pooled across every burst.
const byPosition = new Map();
for (const burst of bursts) {
  burst.forEach((video, i) => {
    if (!byPosition.has(i)) byPosition.set(i, []);
    byPosition.get(i).push(video.views);
  });
}

console.log('\n  position in burst   n   median views');
for (const [pos, views] of [...byPosition.entries()].sort((a, b) => a[0] - b[0])) {
  if (views.length < 2) continue;
  console.log(`  ${String(pos + 1).padStart(8)}         ${String(views.length).padStart(3)}   ${median(views)}`);
}

const first = byPosition.get(0) || [];
const later = [...byPosition.entries()].filter(([p]) => p > 0).flatMap(([, v]) => v);
if (first.length >= 3 && later.length >= 3) {
  const f = median(first);
  const l = median(later);
  console.log(`\n  first of a burst : median ${f} views (n=${first.length})`);
  console.log(`  later in a burst : median ${l} views (n=${later.length})`);
  const verdict =
    f === 0 && l === 0
      ? 'Too little data either way.'
      : f > l * 1.5
        ? 'First-in-burst does noticeably better. Spacing uploads out is worth trying.'
        : l > f * 1.5
          ? 'Later-in-burst does better, which is the opposite of the usual worry.'
          : 'No meaningful difference. Bursting is not costing you anything measurable.';
  console.log(`\n  ${verdict}`);
}

console.log();
