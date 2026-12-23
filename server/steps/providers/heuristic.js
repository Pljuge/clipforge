/**
 * Clip selection with no model at all.
 *
 * Scores candidate windows on speech-pattern signals that correlate with clips
 * that perform: a strong opening line, a self-contained start, a payoff in the
 * back half, specificity, and clean pause boundaries. It cannot understand what
 * is being said, so it will never match an LLM - but it is instant, free, and
 * entirely offline, and it reliably beats picking windows at random.
 */

const MIN_SECONDS = 20;
const MAX_SECONDS = 60;
const IDEAL_SECONDS = 38;

const STOPWORDS = new Set(
  `a about after all also am an and any are as at be because been but by can could did do does doing down for from get got had has have he her here hers him his how i if in into is it its just like me more most my no not now of on one or other our out over said same she should so some such than that the their them then there these they this those to too up us very was we were what when where which who why will with would you your yeah okay ok right thing things going go get really actually`
    .split(/\s+/),
);

/** Openers that signal a fresh, self-contained thought. */
const STRONG_OPENERS = [
  'what', 'why', 'how', 'when', 'who', 'imagine', 'picture', 'think', 'consider',
  'here', 'the', 'nobody', 'everyone', 'everybody', 'most', 'people', 'there',
  'you', 'i', 'we', 'my', 'one', 'listen', 'look', 'let',
];

/** Openers that prove the sentence is continuing an earlier one. */
const CONTINUATION_OPENERS = new Set([
  'and', 'but', 'so', 'because', 'then', 'also', 'which', 'or', 'plus', 'anyway',
  'however', 'though', 'although', 'yet', 'that', 'it', 'they', 'he', 'she',
  'them', 'those', 'these', 'this', 'his', 'her', 'their', 'its',
]);

const CONTRARIAN = [
  'actually', 'truth', 'myth', 'wrong', 'mistake', 'nobody tells', 'never',
  'always', 'secret', 'real reason', 'problem is', 'nobody', 'everyone thinks',
  'turns out', 'surprising', 'counterintuitive', 'opposite', 'backwards',
];

const SUPERLATIVE = [
  'biggest', 'best', 'worst', 'most', 'only', 'first', 'last', 'hardest',
  'easiest', 'fastest', 'single most', 'number one', 'greatest',
];

const PAYOFF = [
  'because', 'which means', 'that means', 'the result', 'so that', 'the point',
  'turns out', 'the answer', 'the reason', 'what happens', 'ends up', 'leads to',
  'in other words', 'the key', 'the trick',
];

const FILLER = ['um', 'uh', 'erm', 'you know', 'i mean', 'sort of', 'kind of', 'like i said'];
const NON_SPEECH = ['[music]', '[applause]', '[laughter]', '[inaudible]', '(music)', '(applause)'];

export async function analyze({ segments, meta, count, brief, termBias, onLog }) {
  if (segments.length < 4) throw new Error('Transcript is too short to analyze.');

  const bias = termBias instanceof Map ? termBias : new Map();
  if (bias.size && onLog) {
    onLog(`Nudging scores with ${bias.size} term${bias.size === 1 ? '' : 's'} learned from your ratings`);
  }

  // Without a model, a brief can only be honoured as keyword matching. Say so
  // rather than implying the words were understood.
  const briefTerms = brief ? [...new Set(contentWords(brief))] : [];
  if (briefTerms.length && onLog) {
    onLog(`Matching your brief by keyword only (${briefTerms.join(', ')}) - heuristic mode cannot read meaning`);
  }

  const globalFreq = documentFrequency(segments);
  const candidates = [];

  // Some auto-caption tracks carry no punctuation at all. Only demand that a clip
  // start after a finished sentence when the transcript actually has sentences.
  const punctuated =
    segments.filter((segment) => endsSentence(segment.text)).length / segments.length;
  const requireCleanStart = punctuated > 0.25;

  for (let i = 0; i < segments.length; i += 1) {
    // A clip that opens mid-thought is not worth scoring at all.
    if (isContinuation(segments[i].text)) continue;
    // The strongest mid-sentence signal is the previous line not having ended.
    if (requireCleanStart && i > 0 && !endsSentence(segments[i - 1].text)) continue;

    for (let j = i; j < segments.length; j += 1) {
      const start = segments[i].start;
      const end = segments[j].end;
      const length = end - start;

      if (length < MIN_SECONDS) continue;
      if (length > MAX_SECONDS) break;

      const window = segments.slice(i, j + 1);
      const previous = i > 0 ? segments[i - 1] : null;
      const next = j + 1 < segments.length ? segments[j + 1] : null;

      candidates.push({
        start,
        end,
        window,
        raw: scoreWindow({ window, length, previous, next, globalFreq, briefTerms, bias }),
      });
    }
  }

  if (candidates.length === 0) {
    throw new Error('No candidate windows of a usable length were found in this transcript.');
  }

  candidates.sort((a, b) => b.raw - a.raw);

  // Greedy non-overlapping selection over the ranked candidates.
  const chosen = [];
  for (const candidate of candidates) {
    if (chosen.some((other) => candidate.start < other.end && other.start < candidate.end)) continue;
    chosen.push(candidate);
    if (chosen.length >= count) break;
  }

  if (onLog) {
    onLog(`Scored ${candidates.length.toLocaleString()} candidate windows without a model`);
    onLog('Heuristic mode writes rough titles - expect to rename these yourself');
  }

  const best = chosen[0].raw;
  const worst = chosen[chosen.length - 1].raw;

  return chosen.map((candidate) => {
    const text = candidate.window.map((segment) => segment.text).join(' ');
    return {
      start_seconds: candidate.start,
      end_seconds: candidate.end,
      title: makeTitle(candidate.window),
      hook: firstWords(text, 12),
      summary: firstWords(text, 26),
      // Map raw scores onto a readable band; these are relative, not absolute.
      score: Math.round(scale(candidate.raw, worst, best, 52, 88)),
      reason: describe(candidate),
      tags: topTerms(candidate.window, globalFreq, 4),
    };
  });
}

/* ---------------------------------------------------------------- scoring -- */

function scoreWindow({ window, length, previous, next, globalFreq, briefTerms = [], bias = new Map() }) {
  const text = window.map((segment) => segment.text).join(' ');
  const lower = text.toLowerCase();
  const opening = firstWords(text, 14).toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);
  const backHalf = words.slice(Math.floor(words.length / 2)).join(' ');

  let score = 0;

  // --- the user's brief, as keyword matching --------------------------------
  // When a brief is given it dominates: a window that mentions none of its terms
  // is almost certainly not what was asked for.
  if (briefTerms.length > 0) {
    let hits = 0;
    let mentions = 0;
    for (const term of briefTerms) {
      const count = countOccurrences(lower, term);
      if (count > 0) {
        hits += 1;
        mentions += count;
      }
    }
    if (hits === 0) score -= 45;
    else score += Math.min(40, hits * 12 + mentions * 2);
  }

  // --- learned taste --------------------------------------------------------
  // Terms drawn from clips this user kept or rejected. Deliberately a nudge:
  // keyword overlap is weak evidence, so it never outweighs structure.
  if (bias.size > 0) {
    let nudge = 0;
    for (const word of new Set(contentWords(text))) {
      nudge += bias.get(word) || 0;
    }
    score += Math.max(-15, Math.min(15, nudge * 1.5));
  }

  // --- opening line ---------------------------------------------------------
  const firstWord = (words[0] || '').replace(/[^a-z']/g, '');
  if (STRONG_OPENERS.includes(firstWord)) score += 8;
  if (CONTINUATION_OPENERS.has(firstWord)) score -= 30;
  if (/\byou\b/.test(opening)) score += 6;
  if (/\d/.test(opening)) score += 7;
  if (/^(what|why|how|when|who)\b/.test(opening)) score += 9;

  for (const phrase of CONTRARIAN) if (opening.includes(phrase)) score += 12;
  for (const phrase of SUPERLATIVE) if (opening.includes(phrase)) score += 9;

  // --- payoff in the back half ---------------------------------------------
  for (const phrase of PAYOFF) if (backHalf.includes(phrase)) score += 5;
  for (const phrase of CONTRARIAN) if (backHalf.includes(phrase)) score += 3;

  // --- specificity ----------------------------------------------------------
  const digits = (lower.match(/\d+/g) || []).length;
  score += Math.min(10, digits * 3);

  // Words that are rare across the whole video but repeated here signal a
  // window that stays on one concrete topic.
  score += Math.min(14, topicConcentration(window, globalFreq) * 14);

  // --- penalties ------------------------------------------------------------
  for (const phrase of FILLER) score -= countOccurrences(lower, phrase) * 2.5;
  for (const phrase of NON_SPEECH) if (lower.includes(phrase)) score -= 12;

  // --- boundaries -----------------------------------------------------------
  const endsClean = endsSentence(window[window.length - 1].text);
  if (endsClean) score += 12;
  else score -= 10;

  if (previous && window[0].start - previous.end > 0.55) score += 6;
  if (next && next.start - window[window.length - 1].end > 0.55) score += 5;

  // --- pace and duration ----------------------------------------------------
  const wordsPerSecond = words.length / length;
  if (wordsPerSecond >= 2.2 && wordsPerSecond <= 3.6) score += 6;
  else if (wordsPerSecond < 1.5) score -= 8;

  score -= Math.abs(length - IDEAL_SECONDS) * 0.22;

  return score;
}

/** Share of the window's content words that are rare in the video as a whole. */
function topicConcentration(window, globalFreq) {
  const counts = new Map();
  let total = 0;

  for (const segment of window) {
    for (const word of contentWords(segment.text)) {
      counts.set(word, (counts.get(word) || 0) + 1);
      total += 1;
    }
  }
  if (total === 0) return 0;

  let weighted = 0;
  for (const [word, count] of counts) {
    if (count < 2) continue;
    const rarity = 1 / (1 + (globalFreq.get(word) || 1));
    weighted += count * rarity;
  }

  return Math.min(1, weighted / Math.max(6, total * 0.08));
}

function documentFrequency(segments) {
  const freq = new Map();
  for (const segment of segments) {
    for (const word of new Set(contentWords(segment.text))) {
      freq.set(word, (freq.get(word) || 0) + 1);
    }
  }
  return freq;
}

function contentWords(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 3 && !STOPWORDS.has(word));
}

/* -------------------------------------------------------------- rendering -- */

/** Pick the most hook-like sentence in the window and clean it into a title. */
function makeTitle(window) {
  let best = window[0].text;
  let bestScore = -Infinity;

  window.slice(0, 4).forEach((segment, index) => {
    const lower = segment.text.toLowerCase();
    let score = 0;
    // The opening line is what a viewer actually sees first, so prefer it unless
    // a later line is clearly stronger.
    if (index === 0) score += 3;
    for (const phrase of CONTRARIAN) if (lower.includes(phrase)) score += 3;
    for (const phrase of SUPERLATIVE) if (lower.includes(phrase)) score += 2;
    if (/^(what|why|how)\b/.test(lower)) score += 3;
    if (/\d/.test(lower)) score += 2;
    // A title that opens on a conjunction reads as a fragment.
    if (isContinuation(segment.text)) score -= 4;
    score -= segment.text.length / 90;
    if (score > bestScore) {
      bestScore = score;
      best = segment.text;
    }
  });

  const cleaned = best
    .replace(/\s+/g, ' ')
    .replace(/^[^a-zA-Z0-9]+/, '')
    // Drop a leading conjunction so the title stands alone.
    .replace(/^(but|and|so|because|then|also|which|however|though)\s+/i, '')
    .trim();
  const trimmed = cleaned.length > 58 ? `${cleaned.slice(0, 55).replace(/\s+\S*$/, '')}...` : cleaned;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function topTerms(window, globalFreq, limit) {
  const counts = new Map();
  for (const segment of window) {
    for (const word of contentWords(segment.text)) {
      counts.set(word, (counts.get(word) || 0) + 1);
    }
  }

  return [...counts.entries()]
    .map(([word, count]) => [word, count / (1 + (globalFreq.get(word) || 1))])
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word]) => word);
}

function describe(candidate) {
  const parts = [];
  const text = candidate.window.map((s) => s.text).join(' ').toLowerCase();
  const opening = firstWords(text, 14);

  if (/^(what|why|how|when|who)\b/.test(opening)) parts.push('opens on a question');
  if (CONTRARIAN.some((p) => opening.includes(p))) parts.push('contrarian hook');
  if (SUPERLATIVE.some((p) => opening.includes(p))) parts.push('strong claim up front');
  if (/\d/.test(opening)) parts.push('leads with a number');
  if (/[.!?]$/.test(candidate.window[candidate.window.length - 1].text.trim())) {
    parts.push('ends on a complete sentence');
  }

  const detail = parts.length ? parts.join(', ') : 'clean start and end with steady pacing';
  return `Selected without a model: ${detail}.`;
}

/* ---------------------------------------------------------------- helpers -- */

function endsSentence(text) {
  return /[.!?]["')\]]?$/.test(text.trim());
}

function isContinuation(text) {
  const first = text.toLowerCase().split(/\s+/)[0]?.replace(/[^a-z']/g, '');
  return CONTINUATION_OPENERS.has(first);
}

function firstWords(text, n) {
  return text.split(/\s+/).slice(0, n).join(' ');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function scale(value, inMin, inMax, outMin, outMax) {
  if (inMax === inMin) return (outMin + outMax) / 2;
  const t = (value - inMin) / (inMax - inMin);
  return outMin + t * (outMax - outMin);
}
