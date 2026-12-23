import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const jobs = new Map();

export const STEPS = [
  { key: 'probe', label: 'Reading video details' },
  { key: 'download', label: 'Downloading video and captions' },
  { key: 'transcript', label: 'Building transcript' },
  { key: 'analyze', label: 'Finding the best moments' },
  { key: 'render', label: 'Cutting and captioning clips' },
];

export function createJob({ url, options }) {
  const job = {
    id: randomUUID().slice(0, 8),
    url,
    options,
    status: 'queued',
    createdAt: Date.now(),
    meta: null,
    steps: STEPS.map((step) => ({ ...step, state: 'pending', detail: '' })),
    logs: [],
    clips: [],
    chat: [],
    error: null,
    // Set once the transcript exists; the chat panel re-cuts from these.
    transcript: null,
    media: null,
    emitter: new EventEmitter(),
  };

  // Many browser tabs may watch one job; Node's default cap of 10 is too low.
  job.emitter.setMaxListeners(50);
  jobs.set(job.id, job);
  return job;
}

export function getJob(id) {
  return jobs.get(id);
}

export function listJobs() {
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(snapshot);
}

/**
 * The serialisable view of a job. The emitter cannot be serialised, and the
 * transcript and media paths are large or private - the browser never needs them.
 */
export function snapshot(job) {
  const { emitter, transcript, media, ...rest } = job;
  return { ...rest, canChat: Boolean(transcript && media) };
}

function emit(job, type, payload) {
  job.emitter.emit('event', { type, ...payload });
}

export function log(job, message) {
  const entry = { at: Date.now(), message };
  job.logs.push(entry);
  if (job.logs.length > 400) job.logs.shift();
  emit(job, 'log', { entry });
}

export function setStep(job, key, state, detail = '') {
  const step = job.steps.find((s) => s.key === key);
  if (!step) return;
  step.state = state;
  step.detail = detail;
  emit(job, 'step', { key, state, detail });
}

export function setMeta(job, meta) {
  job.meta = meta;
  emit(job, 'meta', { meta });
}

export function addClip(job, clip) {
  job.clips.push(clip);
  emit(job, 'clip', { clip });
}

/** Clear the current cut before a chat-driven re-selection replaces it. */
export function resetClips(job) {
  job.clips = [];
  emit(job, 'clips-reset', {});
}

export function addChatTurn(job, role, content) {
  const turn = { role, content, at: Date.now() };
  job.chat.push(turn);
  if (job.chat.length > 60) job.chat.shift();
  emit(job, 'chat', { turn });
  return turn;
}

export function finish(job, error) {
  job.status = error ? 'failed' : 'done';
  job.error = error ? error.message : null;
  if (error) {
    const current = job.steps.find((s) => s.state === 'active');
    if (current) {
      current.state = 'failed';
      current.detail = error.message;
    }
  }
  emit(job, 'done', { status: job.status, error: job.error });
}
