import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { checkBinaries } from './util/bin.js';
import { createJob, getJob, listJobs, snapshot, addChatTurn } from './jobs.js';
import { runPipeline, reselect, pruneWorkDirs, OUTPUT_DIR } from './pipeline.js';
import { chat, chatStatus } from './chat.js';
import { recordRating, summary as feedbackSummary, allRatings, clearRatings } from './feedback.js';
import { noteDownload, noteRating } from './publish-queue.js';
import { MODEL, hasKey } from './steps/providers/anthropic.js';
import { status as ollamaStatus, MODEL as OLLAMA_MODEL } from './steps/providers/ollama.js';
import { status as whisperStatus } from './steps/whisper.js';
import { cookieStatus } from './steps/download.js';

const DEFAULT_PROVIDER = process.env.CLIPFORGE_PROVIDER || 'heuristic';
const PROVIDERS = ['anthropic', 'ollama', 'heuristic'];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 5177;
// There is no login, so only this machine may connect unless HOST says otherwise.
const HOST = process.env.HOST || '127.0.0.1';

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/clips', express.static(OUTPUT_DIR));

const DEFAULT_OPTIONS = {
  provider: DEFAULT_PROVIDER,
  brief: '',
  clipCount: 6,
  layout: 'crop',
  captionStyle: 'karaoke',
  uppercase: true,
  maxHeight: 1080,
  keepSource: false,
};

app.get('/api/health', async (_req, res) => {
  const bins = checkBinaries();
  const ollama = await ollamaStatus();
  res.json({
    binaries: { ok: bins.ok, missing: bins.missing },
    defaultProvider: DEFAULT_PROVIDER,
    providers: {
      anthropic: {
        ready: hasKey(),
        model: MODEL,
        detail: hasKey() ? MODEL : 'no valid ANTHROPIC_API_KEY in .env',
      },
      ollama: {
        ready: ollama.running && ollama.hasModel,
        model: OLLAMA_MODEL,
        detail: !ollama.running
          ? 'Ollama not running'
          : ollama.hasModel
            ? OLLAMA_MODEL
            : `run: ollama pull ${OLLAMA_MODEL}`,
      },
      heuristic: { ready: true, model: 'no model', detail: 'always available' },
    },
    whisper: whisperStatus(),
    cookies: cookieStatus(),
    chat: await chatStatus(),
    feedback: feedbackSummary(),
  });
});

/** Thumbs up/down on one clip, optionally with a note explaining why. */
app.post('/api/jobs/:id/clips/:index/rating', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'No such job' });

  const clip = job.clips[Number(req.params.index)];
  if (!clip) return res.status(404).json({ error: 'No such clip' });

  const rating = req.body?.rating;
  if (rating !== 'up' && rating !== 'down') {
    return res.status(400).json({ error: 'Rating must be "up" or "down".' });
  }

  recordRating({
    jobId: job.id,
    clip,
    rating,
    note: req.body?.note,
    videoTitle: job.meta?.title,
    provider: job.options.provider,
    brief: job.options.brief,
  });

  clip.rating = rating;
  clip.ratingNote = String(req.body?.note || '').trim();

  // Half of the publisher's go-ahead: a clip needs a download AND a thumbs up.
  noteRating(job, clip, rating, req.body?.note);

  res.json({ ok: true, feedback: feedbackSummary() });
});

/** Download MP4 was clicked - the other half of the publisher's go-ahead. */
app.post('/api/jobs/:id/clips/:index/downloaded', (req, res) => {
  const job = getJob(req.params.id);
  const clip = job?.clips[Number(req.params.index)];
  if (!clip) return res.status(404).json({ error: 'No such clip' });

  noteDownload(job, clip);
  res.json({ ok: true });
});

/** What it has learned so far, and a way to wipe it. */
app.get('/api/preferences', (_req, res) => {
  res.json({ summary: feedbackSummary(), ratings: allRatings().slice(0, 100) });
});

app.delete('/api/preferences', (_req, res) => {
  clearRatings();
  res.json({ ok: true, feedback: feedbackSummary() });
});

app.get('/api/jobs', (_req, res) => res.json({ jobs: listJobs() }));

app.post('/api/jobs', (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!/^https?:\/\/\S+$/i.test(url)) {
    return res.status(400).json({ error: 'Provide a full http(s) video URL.' });
  }

  const bins = checkBinaries();
  if (!bins.ok) {
    return res.status(500).json({ error: `Missing required binaries: ${bins.missing.join(', ')}. Run npm install again.` });
  }
  const body = req.body || {};
  const provider = PROVIDERS.includes(body.provider) ? body.provider : DEFAULT_PROVIDER;

  if (provider === 'anthropic' && !hasKey()) {
    return res.status(400).json({
      error:
        'ANTHROPIC_API_KEY is not set. Add it to .env and restart, or pick the Ollama or Heuristic provider to run without an API.',
    });
  }

  const options = {
    ...DEFAULT_OPTIONS,
    provider,
    brief: String(body.brief || '').trim().slice(0, 2000),
    clipCount: clamp(Number(body.clipCount) || DEFAULT_OPTIONS.clipCount, 1, 12),
    layout: body.layout === 'blur' ? 'blur' : 'crop',
    captionStyle: ['karaoke', 'plain', 'none'].includes(body.captionStyle)
      ? body.captionStyle
      : 'karaoke',
    uppercase: body.uppercase !== false,
    maxHeight: [720, 1080, 1440].includes(Number(body.maxHeight)) ? Number(body.maxHeight) : 1080,
    keepSource: body.keepSource === true,
  };

  const job = createJob({ url, options });
  // Fire and forget: the pipeline reports everything through the job's event stream.
  runPipeline(job).finally(() => pruneWorkDirs(3));
  res.status(201).json({ id: job.id });
});

/**
 * One turn of chat about a finished job. A turn may re-cut the video, which the
 * browser sees through the same event stream as the original run.
 */
app.post('/api/jobs/:id/chat', async (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'No such job' });

  const message = String(req.body?.message || '').trim();
  if (!message) return res.status(400).json({ error: 'Say something first.' });
  if (message.length > 4000) return res.status(400).json({ error: 'That message is too long.' });
  if (!job.transcript) {
    return res.status(400).json({ error: 'This job has no transcript loaded, so there is nothing to discuss.' });
  }
  if (job.status === 'running') {
    return res.status(409).json({ error: 'Still working on the current cut - try again when it finishes.' });
  }

  addChatTurn(job, 'user', message);

  try {
    const result = await chat({
      meta: job.meta,
      segments: job.transcript.segments,
      clips: job.clips,
      history: job.chat.slice(0, -1),
      message,
    });

    addChatTurn(job, 'assistant', result.reply);

    if (result.action === 'reselect' && result.brief) {
      // Report the reply first; the re-cut streams in behind it.
      res.json({ reply: result.reply, action: 'reselect', brief: result.brief });
      reselect(job, { brief: result.brief }).catch(() => {});
      return;
    }

    res.json({ reply: result.reply, action: 'none' });
  } catch (error) {
    addChatTurn(job, 'assistant', `(${error.message})`);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/jobs/:id', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'No such job' });
  res.json(snapshot(job));
});

/** Server-sent events: replay current state, then stream every change live. */
app.get('/api/jobs/:id/events', (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'No such job' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  send({ type: 'snapshot', job: snapshot(job) });

  if (job.status === 'done' || job.status === 'failed') {
    send({ type: 'done', status: job.status, error: job.error });
  }

  // The stream deliberately stays open after a run finishes: a chat turn can
  // re-cut the video, and those clips arrive on this same connection.
  const onEvent = (event) => send(event);

  // Proxies and browsers drop idle event streams; a comment line keeps it warm.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 20000);

  function cleanup() {
    clearInterval(heartbeat);
    job.emitter.off('event', onEvent);
  }

  job.emitter.on('event', onEvent);
  req.on('close', cleanup);
});

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

app.listen(PORT, HOST, async (error) => {
  // Express 5 hands listen errors to this callback instead of throwing them.
  if (error) {
    console.error(
      error.code === 'EADDRINUSE'
        ? `\n  Port ${PORT} is already in use. ClipForge may already be running - open http://localhost:${PORT}\n  or set a different PORT in .env.\n`
        : `\n  Could not start: ${error.message}\n`,
    );
    process.exit(1);
  }
  const bins = checkBinaries();
  const ollama = await ollamaStatus();

  console.log(`\n  ClipForge running at http://localhost:${PORT}\n`);
  console.log(`  binaries    ${bins.ok ? 'ffmpeg, ffprobe, yt-dlp ready' : `MISSING: ${bins.missing.join(', ')}`}`);
  console.log(`  default     ${DEFAULT_PROVIDER}`);
  console.log('  providers:');
  console.log(`    anthropic ${hasKey() ? `ready (${MODEL})` : 'no API key'}`);
  console.log(
    `    ollama    ${
      !ollama.running
        ? 'not running'
        : ollama.hasModel
          ? `ready (${OLLAMA_MODEL})`
          : `running, but missing ${OLLAMA_MODEL} - run: ollama pull ${OLLAMA_MODEL}`
    }`,
  );
  console.log('    heuristic ready (no model, no network)');
  const w = whisperStatus();
  console.log(`  speech      ${w.ready ? `ready (${w.detail})` : w.detail}`);
  console.log(`  cookies     ${cookieStatus().detail}`);
  console.log(`\n  output      ${OUTPUT_DIR}\n`);
});
