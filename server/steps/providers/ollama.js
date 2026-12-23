import { CLIP_JSON_SCHEMA, SYSTEM_PROMPT, buildTranscript, buildUserMessage } from '../analyze.js';

const HOST = (process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
export const MODEL = process.env.OLLAMA_MODEL || 'qwen2.5:14b';

// Local models have small context windows compared to a hosted frontier model, so
// long videos get analyzed in overlapping passes and the results merged.
const WORDS_PER_CHUNK = Number(process.env.OLLAMA_CHUNK_WORDS) || 1800;
const CHUNK_OVERLAP = 3;
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 8192;
const TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 900_000;

export async function analyze({ segments, meta, count, brief, preferences, onLog }) {
  await assertModelAvailable(onLog);

  const chunks = chunkSegments(segments, WORDS_PER_CHUNK, CHUNK_OVERLAP);
  // Ask each pass for more than its fair share; the merge step ranks and prunes.
  const perChunk = Math.max(2, Math.ceil(count / chunks.length) + 1);

  if (onLog) {
    onLog(
      `Analyzing with ${MODEL} in ${chunks.length} pass${chunks.length === 1 ? '' : 'es'} ` +
        `(local models have a small context window, so long videos are split)`,
    );
  }

  const all = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const label = `pass ${i + 1}/${chunks.length}`;
    const started = Date.now();

    try {
      const clips = await analyzeChunk({ chunk, meta, count: perChunk, brief, preferences });
      const inRange = clips.filter(
        (clip) => Number(clip.start_seconds) >= chunk.start - 1 && Number(clip.start_seconds) <= chunk.end + 1,
      );
      all.push(...inRange);
      if (onLog) {
        onLog(
          `${label}: ${inRange.length} clips from ${formatRange(chunk)} ` +
            `in ${((Date.now() - started) / 1000).toFixed(0)}s`,
        );
      }
    } catch (error) {
      // One bad pass should not sink the whole video.
      if (onLog) onLog(`${label} failed (${error.message}) - continuing`);
    }
  }

  if (all.length === 0) {
    throw new Error(
      `${MODEL} did not return any usable clips. Try a larger model (OLLAMA_MODEL), or switch the provider to Heuristic.`,
    );
  }

  return all;
}

async function analyzeChunk({ chunk, meta, count, brief, preferences }) {
  const transcript = buildTranscript(chunk.segments);
  const body = {
    model: MODEL,
    stream: false,
    format: CLIP_JSON_SCHEMA,
    options: { temperature: 0.4, num_ctx: NUM_CTX },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content:
          buildUserMessage({ meta, transcript, count, brief, preferences }) +
          `\n\nThis is one section of a longer video, covering ${formatRange(chunk)}. ` +
          `Only return clips whose timestamps fall inside that range.`,
      },
    ],
  };

  const response = await fetch(`${HOST}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }

  const data = await response.json();
  const content = data?.message?.content;
  if (!content) throw new Error('empty response');

  const parsed = JSON.parse(content);
  return Array.isArray(parsed?.clips) ? parsed.clips : [];
}

/** Split the transcript into overlapping windows of roughly N words. */
function chunkSegments(segments, wordsPerChunk, overlap) {
  const chunks = [];
  let current = [];
  let words = 0;

  for (const segment of segments) {
    current.push(segment);
    words += segment.text.split(/\s+/).length;

    if (words >= wordsPerChunk) {
      chunks.push(current);
      // Carry a few segments forward so a moment straddling a boundary is not lost.
      current = current.slice(-overlap);
      words = current.reduce((sum, s) => sum + s.text.split(/\s+/).length, 0);
    }
  }

  if (current.length > overlap) chunks.push(current);

  return chunks.map((list) => ({
    segments: list,
    start: list[0].start,
    end: list[list.length - 1].end,
  }));
}

function formatRange(chunk) {
  return `${Math.floor(chunk.start)}s-${Math.ceil(chunk.end)}s`;
}

/** Fail with something actionable rather than a raw connection error. */
async function assertModelAvailable(onLog) {
  let tags;
  try {
    const response = await fetch(`${HOST}/api/tags`, { signal: AbortSignal.timeout(5000) });
    tags = await response.json();
  } catch {
    throw new Error(
      `Cannot reach Ollama at ${HOST}. Install it from https://ollama.com, then make sure it is running ` +
        `(it starts automatically on Windows; otherwise run "ollama serve").`,
    );
  }

  const installed = (tags?.models || []).map((model) => model.name);
  const have = installed.some((name) => name === MODEL || name.split(':')[0] === MODEL.split(':')[0]);

  if (!have) {
    throw new Error(
      `Ollama is running but "${MODEL}" is not installed. Run:  ollama pull ${MODEL}` +
        (installed.length ? `\nInstalled models: ${installed.join(', ')}` : ''),
    );
  }

  if (onLog) onLog(`Ollama ready at ${HOST}`);
}

export async function status() {
  try {
    const response = await fetch(`${HOST}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const tags = await response.json();
    const models = (tags?.models || []).map((model) => model.name);
    return {
      running: true,
      host: HOST,
      model: MODEL,
      models,
      hasModel: models.some((name) => name.split(':')[0] === MODEL.split(':')[0]),
    };
  } catch {
    return { running: false, host: HOST, model: MODEL, models: [], hasModel: false };
  }
}
