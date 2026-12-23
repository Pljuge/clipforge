/**
 * The publisher's inbox.
 *
 * The publisher only publishes a clip when you have done BOTH things to it: downloaded
 * it, and given it a thumbs up. Either one alone is not a decision - a download
 * might be you checking it in a real player, an upvote might just be teaching
 * the analyzer. Together they mean "this one is good enough to go out".
 *
 * Entries are written whole rather than as references into the job store,
 * because jobs live in memory and do not survive a restart, while the queue has
 * to. Everything the publisher needs to write a title, a description and tags is
 * copied in at the moment you act.
 *
 * This module only ever appends to or updates queue.json. The publisher records what
 * it has actually uploaded in a separate file, published.json, so the two never
 * write to the same place and cannot clobber each other.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'publisher');
const FILE = path.join(DIR, 'queue.json');

/** Entries older than this are dropped, matching the output/ pruning rhythm. */
const MAX_ENTRIES = 200;

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(cache.entries)) cache.entries = [];
  } catch {
    cache = { entries: [] };
  }
  return cache;
}

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(cache, null, 2), 'utf8');
}

/**
 * The file on disk is the thing that gets uploaded, so it is also the identity.
 * Job ids are reused across re-cuts and clip indexes restart at zero each time.
 */
function keyFor(jobId, clip) {
  return `${jobId}/${clip.fileName}`;
}

function upsert(jobId, clip, job, patch) {
  const store = load();
  const key = keyFor(jobId, clip);
  const existing = store.entries.find((entry) => entry.key === key);

  if (existing) {
    Object.assign(existing, patch, { updatedAt: Date.now() });
    trim(store);
    save();
    return existing;
  }

  const entry = {
    key,
    jobId,
    clipIndex: clip.index,
    fileName: clip.fileName,
    // Absolute, so the publisher can hand it straight to the uploader from anywhere.
    filePath: path.join(ROOT, 'output', jobId, clip.fileName),
    bytes: clip.bytes || 0,
    seconds: Math.round(clip.duration || 0),

    downloadedAt: null,
    rating: null,
    ratingNote: '',
    ratedAt: null,

    // Everything the publisher needs to write copy, captured at decision time.
    clip: {
      title: clip.title || '',
      hook: clip.hook || '',
      summary: clip.summary || '',
      reason: clip.reason || '',
      tags: Array.isArray(clip.tags) ? clip.tags : [],
      score: clip.score || 0,
      sourceStart: clip.start ?? null,
      sourceEnd: clip.end ?? null,
    },
    source: {
      url: job?.url || '',
      title: job?.meta?.title || '',
      channel: job?.meta?.uploader || '',
    },
    brief: job?.options?.brief || '',
    provider: job?.options?.provider || '',

    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...patch,
  };

  store.entries.push(entry);
  trim(store);
  save();
  return entry;
}

function trim(store) {
  while (store.entries.length > MAX_ENTRIES) store.entries.shift();
}

/** You clicked Download MP4. Half of the signal. */
export function noteDownload(job, clip) {
  return upsert(job.id, clip, job, { downloadedAt: Date.now() });
}

/**
 * You rated the clip. The other half - but only a thumbs up counts, and a later
 * thumbs down on the same clip retracts it even if it was already queued.
 */
export function noteRating(job, clip, rating, note) {
  return upsert(job.id, clip, job, {
    rating: rating === 'up' ? 'up' : 'down',
    ratingNote: String(note || '').trim().slice(0, 500),
    ratedAt: Date.now(),
  });
}

export function isReady(entry) {
  return Boolean(entry.downloadedAt) && entry.rating === 'up';
}

export function allEntries() {
  return [...load().entries].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Clips you have both downloaded and upvoted, newest first. */
export function readyEntries() {
  return allEntries().filter(isReady);
}

export function queueSummary() {
  const entries = load().entries;
  return {
    total: entries.length,
    ready: entries.filter(isReady).length,
    downloadedOnly: entries.filter((e) => e.downloadedAt && e.rating !== 'up').length,
    upvotedOnly: entries.filter((e) => !e.downloadedAt && e.rating === 'up').length,
  };
}
