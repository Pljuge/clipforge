import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { clock } from '../util/time.js';
import { buildPreferenceBlock, getTermBias, summary } from '../feedback.js';

/** Shape every provider must return, before sanitising. */
export const ClipSchema = z.object({
  start_seconds: z.number().describe('Timestamp where the clip begins, from the transcript markers.'),
  end_seconds: z.number().describe('Timestamp where the clip ends, on a completed sentence.'),
  title: z.string().describe('Punchy post title, under 60 characters, no hashtags.'),
  hook: z.string().describe('The exact spoken words that open the clip, quoted from the transcript.'),
  summary: z.string().describe('One sentence on what happens in the clip.'),
  score: z.number().describe('Short-form potential, 0-100.'),
  reason: z.string().describe('Why this works as a standalone short, in one or two sentences.'),
  tags: z.array(z.string()).describe('Three to six lowercase topic tags, no # symbol.'),
});

export const ResponseSchema = z.object({ clips: z.array(ClipSchema) });

/** JSON Schema form, used by both the Anthropic and Ollama structured-output paths. */
export const CLIP_JSON_SCHEMA = zodOutputFormat(ResponseSchema).schema;

export const SYSTEM_PROMPT = `You are a short-form video editor who has cut thousands of viral clips from long-form interviews, podcasts, and talks. You are given a timestamped transcript of one video. Your job is to find the moments that stand on their own as vertical shorts.

What makes a clip work:
- It hooks fast, but never at the cost of the bit. Cut throat-clearing - "um", "so yeah", "anyway", housekeeping, half-abandoned thoughts. Do NOT cut setup that the payoff depends on. A joke stripped of its premise is not a tighter clip, it is a broken one.
- It is self-contained. A viewer with zero context understands it. If it depends on something said five minutes earlier, it is not a clip.
- It has a payoff. Tension resolves, a question gets answered, a story lands, or a counterintuitive point gets made concrete.
- It ends after the payoff has fully landed, including any tag or callback that comes right after it. Comedians routinely follow a punchline with a second, funnier line; ending before that throws away the best part. Stop before the next unrelated topic begins.
- It rewards a rewatch or provokes a reply: specific numbers, blunt opinions, useful mechanics, surprising reversals.

Jokes and stand-up, specifically:
- A joke is setup plus punchline. The clip must contain both. Starting after the setup is the single most common way to ruin one, and it is the mistake to guard against hardest.
- If a punchline only lands because of a premise established ten or twenty seconds earlier, the clip starts at that premise, not at the punchline.
- A clip that would make a viewer ask "wait, what are they even talking about?" was started too late. Move the start earlier.
- Do not end on the punchline word itself. Let the line finish, and include the tag that follows it.

Viewership and monetisation, by current YouTube Shorts standards:
- These are published as Shorts. A viewer decides to scroll in about one second, so the very first line must be the most arresting thing in the window. If the best line sits ten seconds in, either start there - taking its setup with it - or do not select the moment at all.
- Length: aim for 45-75 seconds. This is measured, not assumed. A 200-Short study of a channel in this exact niche doing 200k median views found their top third averages 55 seconds against 46 for their bottom third - longer clips do BETTER there - and their best performers run 114 and 132 seconds. Do not chase brevity for its own sake. A complete bit at 70 seconds beats a truncated one at 30.
- What actually kills a clip is not length, it is a slow opening. A 70-second clip that earns its first five seconds will be watched; a 25-second one that opens on throat-clearing will not. Spend the length on the bit, never on the run-up.
- Advertiser-friendly rules are applied per video, not per channel. A clip whose CORE content is explicit sexual description, graphic violence, or slurs will earn little or no ad revenue, however funny it is.
- So, when choosing between moments of roughly equal quality, prefer the one that is advertiser-safe. This is a tie-breaker, not a filter: a genuinely great crude bit still beats a mediocre clean one, and a comedian's set is allowed to be crude. Never return a weaker clip purely because it is tamer.
- Prefer moments that reward a rewatch or invite a comment - a reversal, a blunt claim, a specific absurd image. Those drive the replay and engagement signals Shorts ranks on.

What to reject:
- Anything that starts or ends mid-sentence.
- Anything that starts mid-joke: the punchline is inside the window but the setup it depends on is not.
- Setup with the payoff outside the window.
- Pure banter, greetings, sponsor reads, housekeeping, sign-offs.
- Moments that only work with visuals the transcript does not describe.
- Vague inspirational filler with no specific content.

Timestamp rules, which matter more than anything else:
- Every timestamp you output must come from the [seconds] markers in the transcript.
- start_seconds is the marker of the line where the clip's first spoken word occurs. Do not start mid-line.
- end_seconds is the end of the line containing the last word you want. Round up slightly rather than clipping a final word.
- Clips must be between 18 and 150 seconds long and must not overlap each other. Treat 45-75 seconds as the target. Going past 90 needs the bit to genuinely justify it, but never amputate a joke to hit a number: a complete 100-second story beats a broken 40-second one.
- When you are unsure where a bit begins, start one line EARLIER rather than one line later. A second of extra runway costs almost nothing; a missing premise costs the entire clip.
- Before you commit a start_seconds, reread the line before it. If that line is part of the same thought or sets up the same joke, your start is too late - move it back.
- Order clips by score, highest first.

Score honestly and use the full range. 90+ means you would bet on it. 70-89 is strong. 50-69 is usable filler. Do not return anything you would score below 45, even if that means returning fewer clips than requested.`;

/** One transcript line per phrase, prefixed with its start time in seconds. */
export function buildTranscript(segments) {
  return segments.map((segment) => `[${segment.start.toFixed(1)}] ${segment.text}`).join('\n');
}

export function buildUserMessage({ meta, transcript, count, brief, preferences }) {
  const learned = preferences ? `\n\n${preferences}\n` : '';
  // A brief overrides taste, not craft: the timestamp and self-containment rules
  // in the system prompt still apply.
  const steer = brief
    ? `\n\nWhat this user is looking for, in their own words:\n"""\n${brief}\n"""\n` +
      `Treat that as the primary selection criterion. Prefer a moment that matches it at a lower ` +
      `production quality over a polished moment that ignores it. If almost nothing matches, say so ` +
      `by returning fewer clips rather than padding with unrelated ones. The rules about clean ` +
      `sentence boundaries and self-contained clips still apply.`
    : '';

  return `Video title: ${meta.title}
Channel: ${meta.uploader || 'unknown'}
Total duration: ${clock(meta.duration)} (${Math.round(meta.duration)} seconds)

Find the ${count} best short-form clips in this transcript. Return fewer if fewer are genuinely good.${steer}${learned}

Transcript, one line per phrase, prefixed with its start time in seconds:

${transcript}`;
}

/**
 * Dispatch to the configured analyzer. Providers are loaded lazily so that a
 * missing API key or an absent Ollama install only matters if you actually use it.
 */
export async function findClips({ provider = 'anthropic', segments, meta, count = 6, brief = '', onLog }) {
  // Past ratings steer every provider: as prose for the models, as term weights
  // for the heuristic scorer.
  const preferences = buildPreferenceBlock();
  const termBias = getTermBias();
  if (preferences && onLog) {
    const stats = summary();
    onLog(`Applying what you've rated so far (${stats.up} kept, ${stats.down} rejected)`);
  }

  const context = {
    segments,
    meta,
    count,
    brief: String(brief || '').trim(),
    preferences,
    termBias,
    onLog,
  };

  let rawClips;
  switch (provider) {
    case 'ollama': {
      const { analyze } = await import('./providers/ollama.js');
      rawClips = await analyze(context);
      break;
    }
    case 'heuristic': {
      const { analyze } = await import('./providers/heuristic.js');
      rawClips = await analyze(context);
      break;
    }
    case 'anthropic':
    default: {
      const { analyze } = await import('./providers/anthropic.js');
      rawClips = await analyze(context);
      break;
    }
  }

  return sanitizeClips(rawClips, { duration: meta.duration, count, segments });
}

/** A line that ends a sentence is a safe place for a clip to begin after. */
function endsSentence(text) {
  return /[.!?]["')\]]?\s*$/.test(String(text || '').trim());
}

/**
 * The words actually spoken at the top of the clip.
 *
 * The schema asks the model to quote them, and models routinely write a summary
 * instead - "The host describes a road trip" rather than the words
 * themselves. Since the window and the transcript are both right here, we can just
 * read the real opening rather than trusting the field. Downstream this is what
 * copy gets written from, so a summary of a summary is worth avoiding.
 */
function openingWords(start, end, segments, maxWords = 18) {
  if (!segments?.length) return null;

  const inside = segments.filter((segment) => segment.start >= start - 0.01 && segment.start < end);
  if (!inside.length) return null;

  const spoken = inside
    .map((segment) => segment.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spoken) return null;

  const words = spoken.split(' ');
  return words.length > maxWords ? `${words.slice(0, maxWords).join(' ')}...` : spoken;
}

/**
 * Move a clip's start earlier, and say how far it got.
 *
 * Three reasons to do this, in order of how much they matter:
 *   1. The model's start lands mid-line, so the first word is clipped.
 *   2. The line before it is mid-thought - which is what "cut before the joke
 *      started" looks like in the transcript.
 *   3. The clip is under the minimum length and has room behind it.
 *
 * Walking backwards is always safer than forwards: setup precedes payoff, so
 * extra runway at the front can only add context, while extra time at the end
 * runs into the next unrelated topic.
 */
function widenStart(start, end, minLength, maxLength, segments, hasSentences) {
  if (!segments?.length) return Math.max(0, start - 0.6);

  // The line the model's timestamp lands in - start there, not mid-word.
  let index = segments.findIndex((segment) => segment.end > start);
  if (index < 0) index = segments.length - 1;
  let moved = segments[index].start;

  // Never add more than this much runway. Without it, a clip the model sized
  // correctly can be doubled in length by the mid-thought rule alone.
  const floor = Math.max(0, start - MAX_WIDEN_SECONDS);

  for (let hops = 0; hops < 8 && index > 0; hops += 1) {
    const previous = segments[index - 1];
    // Only trust "the previous line was mid-thought" when the transcript is
    // punctuated at all. Auto-captions frequently carry none, and there
    // every line looks unfinished, so this test would walk backwards forever.
    const midThought = hasSentences && !endsSentence(previous.text);
    const tooShort = end - moved < minLength;
    if (!midThought && !tooShort) break;
    if (end - previous.start > maxLength) break;
    if (previous.start < floor && !tooShort) break;

    index -= 1;
    moved = previous.start;
  }

  return Math.max(0, moved);
}

/** Widening may add at most this much runway to the front of a clip. */
const MAX_WIDEN_SECONDS = 12;

/**
 * Whether this transcript is punctuated enough for sentence endings to mean
 * anything. Auto-generated captions often are not, and every rule built on
 * "did that line finish a sentence" is noise below this line.
 */
function hasRealSentences(segments) {
  if (!segments?.length) return false;
  const ends = segments.filter((segment) => endsSentence(segment.text)).length;
  return ends / segments.length >= 0.2;
}

/**
 * Models are good at picking moments and merely decent at arithmetic. Clamp
 * everything to the real video, enforce the length rules, and drop overlaps.
 *
 * The minimum is 18 seconds, matching what the prompt asks for. It used to be
 * 12, which quietly let through the 16-second clips the prompt had already
 * forbidden - a floor the model can ignore is not a floor. Anything short is
 * now widened backwards rather than dropped, because a clip that is too short
 * is usually one that started too late, and the fix for both is the same.
 */
export function sanitizeClips(rawClips, { duration, count, segments, minLength = 18, maxLength = 150 }) {
  const cleaned = [];
  const hasSentences = hasRealSentences(segments);

  for (const clip of rawClips) {
    let start = Math.max(0, Number(clip.start_seconds));
    let end = Number(clip.end_seconds);

    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (duration > 0) end = Math.min(end, duration);

    start = widenStart(start, end, minLength, maxLength, segments, hasSentences);

    // Still short after widening - the room behind it ran out. Take what is
    // available in front before giving up on the clip entirely.
    if (end - start < minLength && duration > 0) {
      end = Math.min(duration, start + minLength);
    }

    const length = end - start;
    if (length < minLength) continue;

    // Too long: take the excess off the FRONT, not the back. The payoff lives at
    // the end of a bit, so trimming the end amputates the punchline - which is
    // the one thing that must survive. Dropping surplus setup costs context;
    // dropping the ending costs the joke.
    if (length > maxLength) {
      start = end - maxLength;
      if (segments?.length) {
        // Land on a line boundary rather than mid-word.
        const line = segments.find((segment) => segment.end > start);
        if (line && end - line.start <= maxLength) start = line.start;
      }
    }

    cleaned.push({
      start,
      end,
      title: String(clip.title || 'Untitled clip').slice(0, 120),
      // The transcript is the authority on what was said, not the model.
      hook: openingWords(start, end, segments) || String(clip.hook || ''),
      summary: String(clip.summary || ''),
      score: Math.max(0, Math.min(100, Math.round(Number(clip.score) || 0))),
      reason: String(clip.reason || ''),
      tags: Array.isArray(clip.tags) ? clip.tags.slice(0, 6).map(String) : [],
    });
  }

  cleaned.sort((a, b) => b.score - a.score);

  // Keep the highest-scoring clip whenever two windows collide.
  const kept = [];
  for (const clip of cleaned) {
    const overlaps = kept.some((other) => clip.start < other.end && other.start < clip.end);
    if (!overlaps) kept.push(clip);
    if (kept.length >= count) break;
  }

  return kept.sort((a, b) => b.score - a.score);
}
