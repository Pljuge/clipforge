import Anthropic from '@anthropic-ai/sdk';
import {
  ResponseSchema,
  SYSTEM_PROMPT,
  buildTranscript,
  buildUserMessage,
} from '../analyze.js';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

export const MODEL = process.env.CLIPFORGE_MODEL || 'claude-opus-5';

/**
 * A key must look real, not like the placeholder shipped in .env.example -
 * otherwise the UI reports "ready" and the run dies at the last step.
 */
export function hasKey() {
  const key = (process.env.ANTHROPIC_API_KEY || '').trim();
  return key.startsWith('sk-ant-') && key.length > 25 && !key.includes('...');
}

export async function analyze({ segments, meta, count, brief, preferences, onLog }) {
  if (!hasKey()) {
    throw new Error(
      (process.env.ANTHROPIC_API_KEY || '').trim()
        ? 'ANTHROPIC_API_KEY in .env still looks like the placeholder. Replace it with a real key, or switch the provider to Ollama or Heuristic.'
        : 'ANTHROPIC_API_KEY is not set. Add it to .env, or switch the provider to Ollama or Heuristic.',
    );
  }

  const client = new Anthropic();
  const transcript = buildTranscript(segments);

  // Roughly four characters per token. Refuse rather than silently truncating.
  const approxTokens = Math.round(transcript.length / 4);
  if (approxTokens > 600_000) {
    throw new Error(
      `Transcript is roughly ${approxTokens.toLocaleString()} tokens, too large for a single request. ` +
        `Try a shorter video, or split this one up.`,
    );
  }
  if (onLog) onLog(`Sending ~${approxTokens.toLocaleString()} tokens of transcript to ${MODEL}`);

  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildUserMessage({ meta, transcript, count, brief, preferences }) }],
    output_config: {
      effort: 'high',
      format: zodOutputFormat(ResponseSchema),
    },
  });

  if (response.stop_reason === 'refusal') {
    throw new Error(
      'The model declined to analyze this transcript' +
        (response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : '.'),
    );
  }

  const parsed = response.parsed_output;
  if (!parsed) throw new Error('Model response could not be parsed into the expected clip format.');

  if (onLog) {
    const { input_tokens: inTok = 0, output_tokens: outTok = 0 } = response.usage || {};
    onLog(`Model returned ${parsed.clips.length} candidate clips (${inTok} in / ${outTok} out tokens)`);
  }

  return parsed.clips;
}
