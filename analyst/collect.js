#!/usr/bin/env node
/**
 * The analyst. It watches the numbers so the publisher does not have to guess.
 *
 *   node analyst/collect.js
 *
 * Deliberately NOT a language model. Everything here is arithmetic over the
 * YouTube Data API: what your own clips actually did, and what is actually
 * getting views in your niche this week. That means it costs zero tokens, runs
 * in a couple of seconds, and its findings are numbers rather than opinions.
 *
 * It writes two files:
 *   data/analyst/history.json   one snapshot per run, so growth can be measured
 *   data/analyst/BRIEF.md       a short digest the publisher reads before writing copy
 *
 * BRIEF.md is kept deliberately small. The publisher loads it on every run, so every
 * line in it costs tokens forever - only things that change a title belong there.
 *
 * Quota: about 300 units of a 10,000/day allowance. Runs daily without strain.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessToken } from '../publisher/youtube.js';
import * as log from '../publisher/log.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'analyst');
const HISTORY = path.join(DIR, 'history.json');
const BRIEF = path.join(DIR, 'BRIEF.md');

/** search.list costs 100 units each, so we sample a few subjects per run. */
const SUBJECTS_PER_RUN = 3;

/** How many rival titles to keep. Enough to see a pattern, few enough to read. */
const RIVALS_KEPT = 8;

const API = 'https://www.googleapis.com/youtube/v3';

async function main() {
  const published = log.all();
  if (!published.length) {
    console.log('Nothing published yet, so there is nothing to measure.');
    return;
  }

  const token = await accessToken();
  const get = async (pathname) => {
    const response = await fetch(`${API}/${pathname}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || `HTTP ${response.status}`);
    return data;
  };

  const mine = await collectMine(get, published);
  const subjects = pickSubjects(published);
  const rivals = await collectRivals(get, subjects);

  const snapshot = {
    at: new Date().toISOString(),
    mine: mine.map(({ videoId, views, likes, comments, title, publishedAt }) => ({
      videoId,
      views,
      likes,
      comments,
      title,
      publishedAt,
    })),
    subjects,
  };

  const history = readHistory();
  const previous = history.snapshots[history.snapshots.length - 1] || null;
  history.snapshots.push(snapshot);
  // A year of daily runs is plenty; older snapshots answer no question we ask.
  while (history.snapshots.length > 365) history.snapshots.shift();

  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(HISTORY, JSON.stringify(history, null, 2), 'utf8');
  fs.writeFileSync(BRIEF, renderBrief({ mine, rivals, previous, subjects }), 'utf8');

  console.log(`${mine.length} of your clips measured, ${rivals.length} rivals sampled.`);
  console.log(`Wrote ${BRIEF}`);
}

/** Views, likes and comments on everything the publisher has published. */
async function collectMine(get, published) {
  const ids = published.map((entry) => entry.videoId);
  const out = [];

  for (let i = 0; i < ids.length; i += 50) {
    const data = await get(
      `videos?part=statistics,snippet&id=${ids.slice(i, i + 50).join(',')}`,
    );
    for (const video of data.items || []) {
      out.push({
        videoId: video.id,
        title: video.snippet.title,
        publishedAt: video.snippet.publishedAt,
        views: Number(video.statistics.viewCount || 0),
        likes: Number(video.statistics.likeCount || 0),
        comments: Number(video.statistics.commentCount || 0),
      });
    }
  }

  return out.sort((a, b) => b.views - a.views);
}

/**
 * Who to research, taken from the clips already published rather than a list
 * someone has to maintain. Make the FIRST tag on every clip its main subject - a
 * person, show or topic - and the channel teaches it what it is about.
 *
 * Subjects rotate by day so each one gets sampled regularly without spending
 * four searches every single run.
 */
function pickSubjects(published) {
  const counts = new Map();
  for (const entry of published) {
    const first = entry.metadata?.tags?.[0];
    if (first) counts.set(first, (counts.get(first) || 0) + 1);
  }

  const all = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  if (all.length <= SUBJECTS_PER_RUN) return all;

  const offset = Math.floor(Date.now() / 864e5) % all.length;
  return Array.from({ length: SUBJECTS_PER_RUN }, (_, i) => all[(offset + i) % all.length]);
}

/** The best-performing short-form videos about each subject from the last week. */
async function collectRivals(get, subjects) {
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const found = [];

  for (const subject of subjects) {
    let results;
    try {
      results = await get(
        `search?part=snippet&q=${encodeURIComponent(subject)}&type=video` +
          `&videoDuration=short&order=viewCount&publishedAfter=${since}&maxResults=${RIVALS_KEPT}`,
      );
    } catch (error) {
      console.error(`  (search for "${subject}" failed: ${error.message})`);
      continue;
    }

    const ids = (results.items || []).map((item) => item.id.videoId).filter(Boolean);
    if (!ids.length) continue;

    const stats = await get(`videos?part=statistics,snippet&id=${ids.join(',')}`);
    for (const video of stats.items || []) {
      found.push({
        subject,
        title: video.snippet.title,
        channel: video.snippet.channelTitle,
        views: Number(video.statistics.viewCount || 0),
      });
    }
  }

  return found.sort((a, b) => b.views - a.views).slice(0, RIVALS_KEPT);
}

function readHistory() {
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY, 'utf8'));
    if (Array.isArray(parsed.snapshots)) return parsed;
  } catch {
    /* first run */
  }
  return { snapshots: [] };
}

/**
 * The digest. Short on purpose: the publisher reads this before every batch, so its
 * length is a recurring token cost. Only facts that would change a title earn
 * a line.
 */
function renderBrief({ mine, rivals, previous, subjects }) {
  const lines = [];
  const total = mine.reduce((sum, video) => sum + video.views, 0);

  lines.push('# What the numbers say', '');
  lines.push(`_Measured ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC._`);
  lines.push('_Facts only. No opinions, no model. You decide what to do with them._', '');

  lines.push('## Your clips', '');
  lines.push(`${mine.length} published, ${total.toLocaleString()} views total, ${Math.round(total / mine.length)} average per clip.`);

  if (previous) {
    const before = new Map(previous.mine.map((v) => [v.videoId, v.views]));
    const gained = mine.reduce((sum, v) => sum + Math.max(0, v.views - (before.get(v.videoId) ?? v.views)), 0);
    const hours = Math.max(1, Math.round((Date.now() - new Date(previous.at)) / 36e5));
    lines.push(`Gained ${gained.toLocaleString()} views in the last ${hours}h.`);
  }
  lines.push('');

  lines.push('**Best performing:**');
  for (const video of mine.slice(0, 3)) {
    lines.push(`- ${video.views.toLocaleString()} views - "${video.title}"`);
  }
  lines.push('', '**Worst performing:**');
  for (const video of mine.slice(-3).reverse()) {
    lines.push(`- ${video.views.toLocaleString()} views - "${video.title}"`);
  }
  lines.push('');

  if (rivals.length) {
    lines.push(`## What is winning right now (${subjects.join(', ')})`, '');
    for (const rival of rivals.slice(0, 6)) {
      lines.push(`- ${rival.views.toLocaleString()} - "${rival.title}" _(${rival.channel})_`);
    }
    lines.push('');

    const titles = rivals.map((r) => r.title);
    const avgLength = Math.round(titles.reduce((sum, t) => sum + t.length, 0) / titles.length);
    const withHash = titles.filter((t) => t.includes('#')).length;
    const withName = titles.filter((t) =>
      subjects.some((s) => t.toLowerCase().includes(s.toLowerCase())),
    ).length;

    lines.push('**Patterns in those titles:**', '');
    lines.push(`- Average length: ${avgLength} characters`);
    lines.push(`- Use hashtags: ${withHash} of ${titles.length}`);
    lines.push(`- Name the subject in the title: ${withName} of ${titles.length}`);
    lines.push('');
  }

  lines.push('---', '');
  lines.push(
    'These are observations about a sample, not instructions. A pattern that shows up',
    'in six rival titles is worth trying; it is not worth abandoning a better title for.',
  );

  return lines.join('\n') + '\n';
}

main().catch((error) => {
  console.error(`\n  Analyst failed: ${error.message}\n`);
  process.exitCode = 1;
});
