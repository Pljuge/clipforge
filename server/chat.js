import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { clock } from './util/time.js';
import { buildTranscript } from './steps/analyze.js';
import { hasKey, MODEL as CLAUDE_MODEL } from './steps/providers/anthropic.js';
import { status as ollamaStatus, MODEL as OLLAMA_MODEL } from './steps/providers/ollama.js';

const OLLAMA_HOST = (process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
const CHAT_NUM_CTX = Number(process.env.OLLAMA_CHAT_NUM_CTX) || 16384;
const CHAT_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 900_000;

/** Roughly how much transcript we are willing to put in the chat context. */
const CHAT_TRANSCRIPT_WORDS = Number(process.env.CLIPFORGE_CHAT_WORDS) || 2600;

const ReplySchema = z.object({
  reply: z.string().describe('What you say back to the user. Conversational, one to four sentences.'),
  action: z.enum(['none', 'reselect']).describe('Whether to re-run clip selection.'),
  brief: z
    .string()
    .describe(
      'When action is reselect, a precise instruction describing what to look for, written for a clip-selection model. Empty string otherwise.',
    ),
});

const CHAT_SYSTEM = `You are the clip assistant for one specific video. You have its transcript with timestamps, and the list of clips currently selected from it.

You can do exactly two things:
1. Answer questions about what is in the video, using the transcript. Quote timestamps when useful.
2. Re-run clip selection when the user wants different clips.

Set action to "reselect" when the user asks for different clips, more clips of a particular kind, or describes new criteria - anything that means the current selection is wrong for them. When you do, write "brief" as a clear, specific instruction aimed at a clip-selection model: describe the kind of moment to look for, not the mechanics of clipping. Write it in the third person, as criteria, not as a message to the user.

Set action to "none" when the user is asking a question, making an observation, or chatting. Answer them; do not re-cut the video just because they mentioned a topic.

Be concrete and brief. If the transcript does not support what the user is asking about, say so plainly rather than guessing. Never invent timestamps or quotes that are not in the transcript.`;

/** Which backend can actually hold a conversation right now. */
export async function chatStatus() {
  const preference = process.env.CLIPFORGE_CHAT_PROVIDER || 'auto';
  const ollama = await ollamaStatus();
  const ollamaReady = ollama.running && ollama.hasModel;

  if (preference === 'ollama') {
    return {
      provider: 'ollama',
      ready: ollamaReady,
      model: OLLAMA_MODEL,
      detail: ollamaReady ? OLLAMA_MODEL : !ollama.running ? 'Ollama not running' : `run: ollama pull ${OLLAMA_MODEL}`,
    };
  }
  if (preference === 'anthropic') {
    return {
      provider: 'anthropic',
      ready: hasKey(),
      model: CLAUDE_MODEL,
      detail: hasKey() ? CLAUDE_MODEL : 'no valid ANTHROPIC_API_KEY in .env',
    };
  }

  // auto: prefer whatever is actually available, local first.
  if (ollamaReady) return { provider: 'ollama', ready: true, model: OLLAMA_MODEL, detail: OLLAMA_MODEL };
  if (hasKey()) return { provider: 'anthropic', ready: true, model: CLAUDE_MODEL, detail: CLAUDE_MODEL };

  return {
    provider: 'ollama',
    ready: false,
    model: OLLAMA_MODEL,
    detail: ollama.running
      ? `Ollama is running - run: ollama pull ${OLLAMA_MODEL}`
      : 'install Ollama, or add an ANTHROPIC_API_KEY',
  };
}

/**
 * Trim the transcript to fit a chat context window.
 *
 * Long videos will not fit, so we keep evenly-spaced sections and mark the gaps
 * explicitly - the model is told what it is missing rather than being handed a
 * silently truncated transcript it might reason over as if complete.
 */
export function condenseTranscript(segments, maxWords = CHAT_TRANSCRIPT_WORDS) {
  const total = segments.reduce((sum, segment) => sum + segment.text.split(/\s+/).length, 0);
  if (total <= maxWords) return { text: buildTranscript(segments), complete: true };

  const keepRatio = maxWords / total;
  const stride = Math.max(2, Math.round(1 / keepRatio));

  const lines = [];
  let skipped = 0;
  for (let i = 0; i < segments.length; i += 1) {
    if (i % stride === 0) {
      if (skipped > 0) {
        lines.push(`[... ${skipped} lines omitted ...]`);
        skipped = 0;
      }
      lines.push(`[${segments[i].start.toFixed(1)}] ${segments[i].text}`);
    } else {
      skipped += 1;
    }
  }
  if (skipped > 0) lines.push(`[... ${skipped} lines omitted ...]`);

  return { text: lines.join('\n'), complete: false };
}

function buildContext({ meta, segments, clips }) {
  const { text, complete } = condenseTranscript(segments);

  const clipList = clips.length
    ? clips
        .map(
          (clip, index) =>
            `${index + 1}. [${clock(clip.start)}-${clock(clip.end)}] "${clip.title}" (score ${clip.score}) - ${clip.summary || clip.hook}`,
        )
        .join('\n')
    : '(no clips selected yet)';

  return `Video: ${meta.title}
Channel: ${meta.uploader || 'unknown'}
Duration: ${clock(meta.duration)}

Clips currently selected:
${clipList}

Transcript${complete ? '' : ' (SHORTENED - evenly sampled across the video, with gaps marked; do not assume the omitted lines say nothing relevant)'}:

${text}`;
}

/**
 * One turn of conversation. Returns the assistant's reply plus an optional
 * instruction to re-select clips.
 */
export async function chat({ meta, segments, clips, history, message }) {
  const status = await chatStatus();
  if (!status.ready) throw new Error(`Chat is unavailable: ${status.detail}`);

  const context = buildContext({ meta, segments, clips });
  const messages = [
    { role: 'user', content: context },
    {
      role: 'assistant',
      content: JSON.stringify({
        reply: "I've read the transcript. Ask me about the video, or tell me what kind of clips you want.",
        action: 'none',
        brief: '',
      }),
    },
    ...history.slice(-8).map((turn) => ({
      role: turn.role,
      content: turn.role === 'assistant' ? JSON.stringify({ reply: turn.content, action: 'none', brief: '' }) : turn.content,
    })),
    { role: 'user', content: message },
  ];

  const result =
    status.provider === 'ollama'
      ? await askOllama(messages)
      : await askClaude(messages);

  return {
    reply: String(result.reply || '').trim() || 'I did not have a response for that.',
    action: result.action === 'reselect' ? 'reselect' : 'none',
    brief: String(result.brief || '').trim(),
    model: status.model,
  };
}

async function askOllama(messages) {
  const response = await fetch(`${OLLAMA_HOST}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      stream: false,
      format: zodOutputFormat(ReplySchema).schema,
      options: { temperature: 0.6, num_ctx: CHAT_NUM_CTX },
      messages: [{ role: 'system', content: CHAT_SYSTEM }, ...messages],
    }),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }

  const data = await response.json();
  const content = data?.message?.content;
  if (!content) throw new Error('Ollama returned an empty response.');
  return JSON.parse(content);
}

async function askClaude(messages) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic();

  const response = await client.messages.parse({
    model: CLAUDE_MODEL,
    max_tokens: 8000,
    system: CHAT_SYSTEM,
    messages,
    output_config: { effort: 'medium', format: zodOutputFormat(ReplySchema) },
  });

  if (response.stop_reason === 'refusal') throw new Error('The model declined to respond.');
  if (!response.parsed_output) throw new Error('Could not parse the chat response.');
  return response.parsed_output;
}
