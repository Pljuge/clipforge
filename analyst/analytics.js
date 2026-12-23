#!/usr/bin/env node
/**
 * The analyst, reading the numbers only YouTube Analytics can see.
 *
 *   node analyst/analytics.js          last 28 days
 *   node analyst/analytics.js 7        last 7 days
 *
 * `diagnose.js` can prove nothing is broken. This says whether anyone is being
 * SHOWN the clips, and what they do when they are - which is the difference
 * between "the titles are not working" and "the clips are not working":
 *
 *   impressions low            -> YouTube is barely distributing you
 *   impressions fine, CTR low  -> people see the title and scroll past
 *   CTR fine, retention low    -> they click and then leave; the clip is the problem
 *
 * If a metric is refused we retry without it and say so,
 * rather than reporting a zero that is really an absence.
 */
import 'dotenv/config';
import { accessToken, myChannel } from '../publisher/youtube.js';

const DAYS = Number(process.argv[2]) || 28;
const API = 'https://youtubeanalytics.googleapis.com/v2/reports';

const end = new Date();
const start = new Date(Date.now() - DAYS * 864e5);
const fmt = (d) => d.toISOString().slice(0, 10);

const token = await accessToken();

async function report(params) {
  const query = new URLSearchParams({
    ids: 'channel==MINE',
    startDate: fmt(start),
    endDate: fmt(end),
    ...params,
  });
  const response = await fetch(`${API}?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json();
  if (!response.ok) {
    return { error: data.error?.message || `HTTP ${response.status}` };
  }
  return data;
}

/** Ask for everything; drop whatever this account is not allowed to have. */
async function tolerant(metrics, params = {}) {
  let asked = [...metrics];
  for (let attempt = 0; attempt < metrics.length; attempt += 1) {
    const result = await report({ metrics: asked.join(','), ...params });
    if (!result.error) return { result, asked, dropped: metrics.filter((m) => !asked.includes(m)) };

    // "The metric X is not supported" - remove the named one and try again.
    const named = metrics.find((m) => result.error.includes(m));
    if (!named || asked.length === 1) return { error: result.error, asked };
    asked = asked.filter((m) => m !== named);
  }
  return { error: 'could not find a working metric set' };
}

const channel = await myChannel();
console.log(`\n=== ${channel.title} — last ${DAYS} days ===\n`);

/* ---------- the headline numbers ---------- */

const WANTED = [
  'views',
  'estimatedMinutesWatched',
  'averageViewDuration',
  'averageViewPercentage',
  'subscribersGained',
  'videoThumbnailImpressions',
  'videoThumbnailImpressionsClickRate',
];

const totals = await tolerant(WANTED);

if (totals.error) {
  console.log(`Could not read analytics: ${totals.error}\n`);
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(totals.error)) {
    console.log('Enable it here, then re-run:');
    console.log('  https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com\n');
  } else if (/insufficient|scope|forbidden/i.test(totals.error)) {
    console.log('The saved token predates the analytics scope. Re-authorise:');
    console.log('  node publisher/auth.js\n');
  }
  process.exit(1);
}

const row = totals.result.rows?.[0] || [];
const value = (name) => {
  const i = totals.asked.indexOf(name);
  return i < 0 ? null : row[i];
};

const show = (label, name, suffix = '', dp = 0) => {
  const v = value(name);
  if (v === null) return;
  const n = typeof v === 'number' ? v.toFixed(dp) : v;
  console.log(`  ${label.padEnd(26)} ${n}${suffix}`);
};

console.log('## The numbers\n');
show('views', 'views');
show('impressions', 'videoThumbnailImpressions');
show('click-through rate', 'videoThumbnailImpressionsClickRate', '%', 2);
show('avg view duration', 'averageViewDuration', 's');
show('avg % of clip watched', 'averageViewPercentage', '%', 1);
show('watch time (minutes)', 'estimatedMinutesWatched');
show('subscribers gained', 'subscribersGained');

if (totals.dropped?.length) {
  console.log(`\n  (not available to this account: ${totals.dropped.join(', ')})`);
}

/* ---------- where the views come from ---------- */

const traffic = await report({
  metrics: 'views,estimatedMinutesWatched',
  dimensions: 'insightTrafficSourceType',
  sort: '-views',
  maxResults: '10',
});

console.log('\n## Where the views come from\n');
if (traffic.error) {
  console.log(`  unavailable: ${traffic.error}`);
} else if (!traffic.rows?.length) {
  console.log('  No traffic data yet.');
} else {
  const total = traffic.rows.reduce((s, r) => s + r[1], 0);
  for (const [source, views] of traffic.rows) {
    const pct = total ? Math.round((views / total) * 100) : 0;
    console.log(`  ${String(source).padEnd(24)} ${String(views).padStart(6)}  ${pct}%`);
  }
  console.log('\n  SHORTS = the Shorts feed. That is the one that scales.');
  console.log('  YT_SEARCH = people searching. NO_LINK_OTHER = direct/unknown.');
}

/* ---------- best and worst clips by retention ---------- */

const perVideo = await report({
  metrics: 'views,averageViewPercentage',
  dimensions: 'video',
  sort: '-views',
  maxResults: '10',
});

console.log('\n## Top clips, and how much of each gets watched\n');
if (perVideo.error) {
  console.log(`  unavailable: ${perVideo.error}`);
} else if (!perVideo.rows?.length) {
  console.log('  No per-video data yet.');
} else {
  for (const [id, views, pct] of perVideo.rows) {
    console.log(`  ${String(views).padStart(5)} views  ${String(pct.toFixed(0)).padStart(3)}% watched  ${id}`);
  }
  console.log('\n  Under ~50% watched means the clip loses people partway.');
  console.log('  Over ~80% with low views means the clip is fine and nobody is seeing it.');
}

console.log();
