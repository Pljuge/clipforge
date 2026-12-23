/**
 * What the publisher has done, and what you corrected afterwards.
 *
 * Deliberately a separate file from data/publisher/queue.json. ClipForge owns the
 * queue and only ever appends to it; the publisher owns this and never touches the
 * queue. Two writers, two files, no clobbering.
 *
 * Every entry keeps the metadata that was uploaded, not just the video id, so a
 * correction has something concrete to compare against - and so the record still
 * reads sensibly after the clip is pruned from output/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'publisher');
export const LOG_FILE = path.join(DIR, 'published.json');

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
    if (!Array.isArray(cache.published)) cache.published = [];
  } catch {
    cache = { published: [] };
  }
  return cache;
}

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(LOG_FILE, JSON.stringify(cache, null, 2), 'utf8');
}

export function record({ key, videoId, url, privacy, metadata, sourceTitle, filePath }) {
  const store = load();
  const entry = {
    key,
    videoId,
    url,
    privacy,
    metadata,
    sourceTitle: sourceTitle || '',
    filePath: filePath || '',
    uploadedAt: new Date().toISOString(),
    // Filled in later if you correct it.
    corrections: [],
  };
  store.published.push(entry);
  save();
  return entry;
}

export function find(idOrKey) {
  return (
    load().published.find((entry) => entry.videoId === idOrKey || entry.key === idOrKey) || null
  );
}

/** Which queue keys already went up, so the publisher never posts the same clip twice. */
export function publishedKeys() {
  return new Set(load().published.map((entry) => entry.key));
}

export function all() {
  return [...load().published].reverse();
}

export function setPrivacy(videoId, privacy) {
  const entry = find(videoId);
  if (!entry) return null;
  entry.privacy = privacy;
  save();
  return entry;
}

/**
 * You corrected it. Kept alongside the video so the
 * pattern is visible later: three corrections about the same thing is a rule
 * that belongs in PLAYBOOK.md, not a one-off.
 */
export function addCorrection(videoId, { note, before, after }) {
  const entry = find(videoId);
  if (!entry) return null;
  entry.corrections.push({ at: new Date().toISOString(), note, before, after });
  if (after) entry.metadata = { ...entry.metadata, ...after };
  save();
  return entry;
}
