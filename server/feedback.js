import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const FILE = path.join(DATA_DIR, 'feedback.json');

/** Ratings older than this many entries are dropped; taste drifts. */
const MAX_RATINGS = 400;

/** How many examples of each kind to put in front of the model. */
const EXAMPLES_PER_SIDE = 8;

const STOPWORDS = new Set(
  `a about after all also am an and any are as at be been but by can could did do does for from get got had has have he her here his how i if in into is it its just like me more most my no not now of on one or other our out over said same she should so some such than that the their them then there these they this those to too up us very was we were what when where which who why will with would you your yeah okay ok right thing things going go really actually`.split(
    /\s+/,
  ),
);

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(cache.ratings)) cache.ratings = [];
  } catch {
    cache = { ratings: [] };
  }
  return cache;
}

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(cache, null, 2), 'utf8');
}

/**
 * Record a thumbs up/down on one clip. We keep the clip's own text rather than a
 * reference to it, so ratings stay meaningful after the video is cleaned up.
 */
export function recordRating({ jobId, clip, rating, note, videoTitle, provider, brief }) {
  const store = load();

  // One rating per clip: re-rating replaces the old verdict.
  const key = `${jobId}:${clip.index}`;
  const existing = store.ratings.findIndex((entry) => entry.key === key);
  const entry = {
    key,
    jobId,
    rating: rating === 'up' ? 'up' : 'down',
    note: String(note || '').trim().slice(0, 500),
    at: Date.now(),
    videoTitle: videoTitle || '',
    provider: provider || '',
    brief: brief || '',
    title: clip.title || '',
    hook: clip.hook || '',
    summary: clip.summary || '',
    tags: Array.isArray(clip.tags) ? clip.tags : [],
    seconds: Math.round((clip.end - clip.start) || 0),
    score: clip.score || 0,
  };

  if (existing >= 0) store.ratings[existing] = entry;
  else store.ratings.push(entry);

  while (store.ratings.length > MAX_RATINGS) store.ratings.shift();
  save();
  return entry;
}

export function getRating(jobId, index) {
  return load().ratings.find((entry) => entry.key === `${jobId}:${index}`) || null;
}

export function summary() {
  const { ratings } = load();
  const up = ratings.filter((r) => r.rating === 'up').length;
  return {
    total: ratings.length,
    up,
    down: ratings.length - up,
    notes: ratings.filter((r) => r.note).length,
    // Enough signal to be worth putting in a prompt.
    active: ratings.length >= 3,
  };
}

export function allRatings() {
  return [...load().ratings].sort((a, b) => b.at - a.at);
}

export function clearRatings() {
  cache = { ratings: [] };
  save();
}

/**
 * Turn past ratings into an instruction block for the selection prompt.
 *
 * This is learning by example, not model training: the clips you liked and
 * disliked are shown to the model each run so it can infer your taste. Notes you
 * leave carry the most weight, because they say *why*.
 */
export function buildPreferenceBlock() {
  const { ratings } = load();
  if (ratings.length < 3) return '';

  const recent = [...ratings].sort((a, b) => b.at - a.at);
  const liked = recent.filter((r) => r.rating === 'up').slice(0, EXAMPLES_PER_SIDE);
  const disliked = recent.filter((r) => r.rating === 'down').slice(0, EXAMPLES_PER_SIDE);
  if (liked.length === 0 && disliked.length === 0) return '';

  const render = (entry) => {
    const parts = [`  - "${entry.title}" (${entry.seconds}s) - opens: "${truncate(entry.hook, 90)}"`];
    if (entry.note) parts.push(`    the user said: "${entry.note}"`);
    return parts.join('\n');
  };

  const lines = ['This user has rated previous clips. Learn their taste from these examples.'];

  if (liked.length) {
    lines.push('', 'Clips they KEPT:', liked.map(render).join('\n'));
  }
  if (disliked.length) {
    lines.push('', 'Clips they REJECTED:', disliked.map(render).join('\n'));
  }

  // Only worth saying when it argues for LONGER clips than the floor already
  // demands. A low average is almost always an artefact rather than a taste:
  // clips that were cut short get kept anyway, and reporting their average
  // teaches the model to reproduce the truncation. Below this it carries no
  // information the prompt does not already state, and can only do harm.
  const durations = liked.map((entry) => entry.seconds).filter(Boolean);
  if (durations.length >= 3) {
    const avg = Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
    if (avg >= 30) {
      lines.push('', `Their kept clips average about ${avg} seconds - lean longer than you otherwise would.`);
    }
  }

  lines.push(
    '',
    'Infer what these have in common and apply it. Their notes matter more than the examples themselves. ' +
      'This is a preference, not a rule: it never overrides an explicit brief, and it never justifies a clip ' +
      'that starts mid-sentence, starts mid-joke, or has no payoff.',
    '',
    // Taste and timing are different kinds of feedback and must not be blended.
    // "I did not find this funny" is a preference; "you cut before the joke
    // started" is a defect report about the timestamps, and letting it be
    // averaged in with taste is how the same bad cut keeps coming back.
    'One exception, to be treated as a hard correction rather than a preference: if a note complains about ' +
      'WHERE a clip started or ended - cut too early, started mid-joke, missed the setup, ended before the ' +
      'punchline landed - that is a defect in the timestamps, not a matter of taste. Fix it by widening the ' +
      'window: begin at the start of the bit, end after the payoff has fully landed. Apply that to every clip ' +
      'you select from now on, not only to ones resembling the example.',
  );

  return lines.join('\n');
}

/**
 * Word-level bias for the heuristic analyzer, which has no way to read the
 * preference block. Terms common in kept clips score up, terms common in
 * rejected clips score down.
 */
export function getTermBias() {
  const { ratings } = load();
  if (ratings.length < 3) return new Map();

  const bias = new Map();
  for (const entry of ratings) {
    const direction = entry.rating === 'up' ? 1 : -1;
    const text = `${entry.title} ${entry.hook} ${entry.summary} ${entry.tags.join(' ')} ${entry.note}`;
    for (const word of new Set(words(text))) {
      bias.set(word, (bias.get(word) || 0) + direction);
    }
  }

  // Drop terms that appeared once; they are noise, not taste.
  for (const [word, weight] of [...bias]) {
    if (Math.abs(weight) < 2) bias.delete(word);
  }
  return bias;
}

function words(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 3 && !STOPWORDS.has(word));
}

function truncate(text, max) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
