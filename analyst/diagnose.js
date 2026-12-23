#!/usr/bin/env node
/**
 * Checks whether the channel is actually broken or just new.
 *
 *   node analyst/diagnose.js
 *
 * "Am I being suppressed?" is usually unanswerable by feel, because a new
 * channel and a throttled channel look identical from the outside: both get
 * very few views. So this separates the two questions:
 *
 *   1. Is anything actually WRONG - rejected uploads, a made-for-kids flag,
 *      region blocks, videos stuck processing, anything not public. These are
 *      facts the API will state outright, and they are the real reach-killers.
 *   2. Are the numbers NORMAL for the age - views grouped by how long each
 *      clip has been up, so a day-old zero is not mistaken for a dead one.
 *
 * What it cannot see: impressions, click-through rate, and traffic sources.
 * Those come from `node analyst/analytics.js`.
 */
import 'dotenv/config';
import { getVideo, myChannel } from '../publisher/youtube.js';
import * as log from '../publisher/log.js';

const channel = await myChannel();
const entries = log.all();

const videos = [];
for (const entry of entries) {
  const v = await getVideo(entry.videoId, 'snippet,status,statistics,contentDetails');
  if (!v) continue;
  videos.push({
    id: v.id,
    title: v.snippet.title,
    publishedAt: new Date(v.snippet.publishedAt),
    ageHours: (Date.now() - new Date(v.snippet.publishedAt)) / 36e5,
    views: Number(v.statistics?.viewCount || 0),
    likes: Number(v.statistics?.likeCount || 0),
    comments: Number(v.statistics?.commentCount || 0),
    privacy: v.status?.privacyStatus,
    upload: v.status?.uploadStatus,
    rejection: v.status?.rejectionReason || null,
    failure: v.status?.failureReason || null,
    madeForKids: v.status?.madeForKids,
    embeddable: v.status?.embeddable,
    regionBlocked: v.contentDetails?.regionRestriction?.blocked?.length || 0,
    regionAllowed: v.contentDetails?.regionRestriction?.allowed?.length || 0,
  });
}

console.log(`\n=== ${channel.title} — ${videos.length} videos, ${channel.subscribers} subscribers ===\n`);

/* ---------- 1. is anything actually wrong ---------- */

const problems = [];
for (const v of videos) {
  if (v.privacy !== 'public') problems.push(`${v.id} is ${v.privacy}, not public`);
  if (v.upload !== 'processed') problems.push(`${v.id} uploadStatus=${v.upload}`);
  if (v.rejection) problems.push(`${v.id} REJECTED: ${v.rejection}`);
  if (v.failure) problems.push(`${v.id} FAILED: ${v.failure}`);
  if (v.madeForKids) problems.push(`${v.id} is flagged made-for-kids (kills reach and disables many features)`);
  if (v.embeddable === false) problems.push(`${v.id} is not embeddable`);
  if (v.regionBlocked) problems.push(`${v.id} is blocked in ${v.regionBlocked} regions`);
  if (v.regionAllowed) problems.push(`${v.id} is allowed in only ${v.regionAllowed} regions`);
}

console.log('## Is anything actually wrong\n');
if (problems.length) {
  for (const p of problems) console.log(`  PROBLEM: ${p}`);
} else {
  console.log('  Nothing. Every video is public, processed, not made-for-kids,');
  console.log('  embeddable, and unrestricted by region. No rejections, no failures.');
}

/* ---------- 2. are the numbers normal for the age ---------- */

const buckets = [
  { label: 'under 6h', min: 0, max: 6 },
  { label: '6-24h', min: 6, max: 24 },
  { label: '1-2 days', min: 24, max: 48 },
  { label: 'over 2 days', min: 48, max: Infinity },
];

console.log('\n## Views by how long it has been up\n');
console.log('  age          n    total   median   best    zeroes');
for (const b of buckets) {
  const inBucket = videos.filter((v) => v.ageHours >= b.min && v.ageHours < b.max);
  if (!inBucket.length) continue;
  const views = inBucket.map((v) => v.views).sort((a, b) => a - b);
  const total = views.reduce((s, n) => s + n, 0);
  const mid = Math.floor(views.length / 2);
  const median = views.length % 2 ? views[mid] : Math.round((views[mid - 1] + views[mid]) / 2);
  const zeroes = views.filter((n) => n === 0).length;
  console.log(
    `  ${b.label.padEnd(12)} ${String(inBucket.length).padStart(2)}  ${String(total).padStart(6)}   ${String(median).padStart(6)}  ${String(views[views.length - 1]).padStart(5)}    ${zeroes}/${inBucket.length}`,
  );
}

const total = videos.reduce((s, v) => s + v.views, 0);
const engaged = videos.filter((v) => v.views > 0);
const likes = videos.reduce((s, v) => s + v.likes, 0);

console.log('\n## Overall\n');
console.log(`  total views      ${total.toLocaleString()}`);
console.log(`  videos with >0   ${engaged.length} of ${videos.length}`);
console.log(`  total likes      ${likes}`);
console.log(`  like rate        ${total ? (likes / total * 100).toFixed(2) : '0'}% of views`);
console.log(`  oldest video     ${Math.round(Math.max(...videos.map((v) => v.ageHours)))}h old`);

console.log('\n## What this cannot tell you\n');
console.log('  Impressions, click-through rate and traffic sources. Run');
console.log('  `node analyst/analytics.js` for those. Everything above can rule a block');
console.log('  OUT; it cannot rule one IN.\n');
