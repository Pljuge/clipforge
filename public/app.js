const $ = (id) => document.getElementById(id);

const form = $('job-form');
const submitButton = $('submit');
const formError = $('form-error');
const progressPanel = $('progress');
const resultsPanel = $('results');
const clipGrid = $('clips');
const logBox = $('log');
const stepList = $('steps');

let stream = null;
let currentJobId = null;
let chatInfo = null;

/* ---------- setup check ---------- */

let providerHealth = null;

async function checkHealth() {
  try {
    const health = await fetch('/api/health').then((r) => r.json());
    providerHealth = health.providers;
    chatInfo = health.chat;

    // Only a genuine problem is red. A provider you simply have not set up is
    // greyed, not alarming.
    const parts = [
      health.binaries.ok
        ? '<span class="ok">ffmpeg + yt-dlp</span>'
        : `<span class="bad">missing: ${health.binaries.missing.join(', ')}</span>`,
    ];

    const ready = Object.entries(health.providers)
      .filter(([, info]) => info.ready)
      .map(([name]) => name);
    const off = Object.entries(health.providers)
      .filter(([, info]) => !info.ready)
      .map(([name]) => name);

    if (ready.length) parts.push(`<span class="ok">${ready.join(', ')}</span>`);
    if (off.length) parts.push(`<span class="off">${off.join(', ')} not set up</span>`);
    if (health.whisper) {
      parts.push(
        health.whisper.ready
          ? `<span class="ok">speech: ${health.whisper.model}</span>`
          : '<span class="off">no speech-to-text</span>',
      );
    }
    if (health.feedback?.total) {
      parts.push(`<span class="off">${health.feedback.up}&#9650; ${health.feedback.down}&#9660;</span>`);
    }

    $('health').innerHTML = parts.join('');
    if (health.feedback) updateLearnedBadge(health.feedback);

    // Default to whatever the server prefers, but never to a provider that is
    // not actually usable right now.
    const select = $('provider');
    const preferred = health.defaultProvider;
    select.value = health.providers[preferred]?.ready
      ? preferred
      : Object.keys(health.providers).find((name) => health.providers[name].ready) || 'heuristic';

    updateProviderNote();
  } catch {
    $('health').innerHTML = '<span class="bad">server unreachable</span>';
  }
}

function updateProviderNote() {
  const note = $('provider-note');
  const info = providerHealth?.[$('provider').value];
  if (!info) {
    note.textContent = '';
    return;
  }
  note.textContent = info.detail;
  note.className = `provider-note ${info.ready ? '' : 'warn'}`;
}

$('provider').addEventListener('change', updateProviderNote);

/* ---------- submit ---------- */

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError(null);

  const payload = {
    url: $('url').value.trim(),
    provider: $('provider').value,
    brief: $('brief').value.trim(),
    clipCount: Number($('clipCount').value),
    layout: $('layout').value,
    captionStyle: $('captionStyle').value,
    maxHeight: Number($('maxHeight').value),
    uppercase: $('uppercase').checked,
    keepSource: $('keepSource').checked,
  };

  setBusy(true);
  resetView();

  try {
    const response = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not start the job.');
    watch(data.id);
  } catch (error) {
    showError(error.message);
    setBusy(false);
  }
});

/* ---------- live updates ---------- */

const LAST_JOB_KEY = 'clipforge.lastJob';

function rememberJob(jobId) {
  try {
    localStorage.setItem(LAST_JOB_KEY, jobId);
  } catch {
    /* private windows and blocked storage are fine - restore is a convenience */
  }
}

/**
 * Reattach to the last job after a refresh. The server keeps jobs in memory, so
 * everything - clips, logs, chat - can be rebuilt from one snapshot.
 */
async function restoreLastJob() {
  let jobId = null;
  try {
    jobId = localStorage.getItem(LAST_JOB_KEY);
  } catch {
    return;
  }
  if (!jobId) return;

  try {
    const response = await fetch(`/api/jobs/${jobId}`);
    if (!response.ok) {
      try {
        localStorage.removeItem(LAST_JOB_KEY);
      } catch {
        /* nothing to clean up */
      }
      return;
    }
    const job = await response.json();
    currentJobId = jobId;
    applySnapshot(job);
    // Reattach the live stream so a re-cut still streams in.
    watch(jobId, { restoring: true });
  } catch {
    /* server restarted or the job aged out - start clean */
  }
}

/** Rebuild the whole view from a job snapshot. */
function applySnapshot(job) {
  renderSteps(job.steps);
  if (job.meta) renderMeta(job.meta);

  logBox.textContent = '';
  job.logs.forEach((entry) => appendLog(entry.message));

  clipGrid.innerHTML = '';
  job.clips.forEach(addClipCard);

  chatLog.innerHTML = '';
  (job.chat || []).forEach((turn) => addBubble(turn.role, turn.content));

  progressPanel.classList.remove('hidden');
  if (job.url) $('url').value = job.url;
  if (job.options?.brief) $('brief').value = job.options.brief;
  if (job.options?.provider) $('provider').value = job.options.provider;

  if (job.status === 'done') {
    openChat();
    collapseProgress(true);
  }
  if (job.status === 'failed' && job.error) showError(job.error);
  setBusy(job.status === 'running');
}

function watch(jobId, { restoring = false } = {}) {
  if (stream) stream.close();
  currentJobId = jobId;
  rememberJob(jobId);
  progressPanel.classList.remove('hidden');
  $('empty-state').classList.add('hidden');
  if (!restoring) collapseProgress(false);

  stream = new EventSource(`/api/jobs/${jobId}/events`);

  stream.onmessage = (message) => {
    const event = JSON.parse(message.data);

    switch (event.type) {
      case 'snapshot':
        // applySnapshot clears first, so a reconnect never duplicates cards.
        applySnapshot(event.job);
        break;
      case 'step':
        updateStep(event.key, event.state, event.detail);
        break;
      case 'meta':
        renderMeta(event.meta);
        break;
      case 'log':
        appendLog(event.entry.message);
        break;
      case 'clip':
        addClipCard(event.clip);
        break;
      case 'clips-reset':
        clipGrid.innerHTML = '';
        $('results-count').textContent = '';
        break;
      case 'chat':
        // Turns the server recorded that this tab did not render itself.
        if (event.turn.role === 'assistant') replacePendingBubble(event.turn.content);
        break;
      case 'done':
        if (event.error) showError(event.error);
        setBusy(false);
        setChatBusy(false);
        if (event.status === 'done') {
          openChat();
          collapseProgress(true);
        }
        break;
    }
  };

  stream.onerror = () => {
    // The stream stays open for chat, so a closed state is a genuine drop.
    if (stream && stream.readyState === EventSource.CLOSED) {
      setBusy(false);
      setChatBusy(false);
    }
  };
}

/* ---------- chat ---------- */

const chatPanel = $('chat-panel');
const chatLog = $('chat-log');
const chatForm = $('chat-form');
const chatInput = $('chat-message');
const chatSend = $('chat-send');

function openChat() {
  if (!currentJobId) return;
  const info = chatInfo;
  chatPanel.classList.remove('hidden');
  $('chat-model').textContent = info?.ready ? `via ${info.model}` : info?.detail || '';
  chatInput.disabled = !info?.ready;
  chatSend.disabled = !info?.ready;
  chatInput.placeholder = info?.ready
    ? "What's in this video? Or: find the funniest bits instead"
    : `Chat needs a local model — ${info?.detail || 'unavailable'}`;
}

chatForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const message = chatInput.value.trim();
  if (!message || !currentJobId) return;

  addBubble('user', message);
  chatInput.value = '';
  setChatBusy(true);
  const pending = addBubble('assistant', 'Thinking…', 'pending');

  try {
    const response = await fetch(`/api/jobs/${currentJobId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Chat failed.');

    pending.classList.remove('pending');
    pending.textContent = data.reply;

    if (data.action === 'reselect') {
      const note = document.createElement('span');
      note.className = 'recut';
      note.textContent = `Re-cutting for: ${data.brief}`;
      pending.appendChild(note);
      // Clips stream back over the event stream; keep the composer locked.
      setBusy(true);
      return;
    }
  } catch (error) {
    pending.classList.remove('pending');
    pending.textContent = error.message;
  }

  setChatBusy(false);
});

function addBubble(role, text, extraClass = '') {
  const bubble = document.createElement('div');
  bubble.className = `bubble ${role} ${extraClass}`.trim();
  bubble.textContent = text;
  chatLog.appendChild(bubble);
  chatLog.scrollTop = chatLog.scrollHeight;
  return bubble;
}

/** Fill in a "Thinking…" bubble if one is still waiting. */
function replacePendingBubble(text) {
  const pending = chatLog.querySelector('.bubble.pending');
  if (!pending) return;
  pending.classList.remove('pending');
  pending.textContent = text;
}

function setChatBusy(busy) {
  const ready = chatInfo?.ready;
  chatInput.disabled = busy || !ready;
  chatSend.disabled = busy || !ready;
  chatSend.textContent = busy ? '…' : 'Send';
}

/* ---------- rendering ---------- */

function renderMeta(meta) {
  $('meta').innerHTML = `
    ${meta.thumbnail ? `<img src="${escapeHtml(meta.thumbnail)}" alt="" />` : ''}
    <div>
      <h3>${escapeHtml(meta.title)}</h3>
      <p>${escapeHtml(meta.uploader || '')} · ${formatClock(meta.duration)}</p>
    </div>`;
}

function renderSteps(steps) {
  stepList.innerHTML = steps
    .map(
      (step) => `
      <li data-key="${step.key}" class="${step.state}">
        <span class="dot">${stepIcon(step.state)}</span>
        <span class="label">${escapeHtml(step.label)}</span>
        <span class="detail">${escapeHtml(step.detail || '')}</span>
      </li>`,
    )
    .join('');
}

function updateStep(key, state, detail) {
  const item = stepList.querySelector(`[data-key="${key}"]`);
  if (!item) return;
  item.className = state;
  item.querySelector('.dot').innerHTML = stepIcon(state);
  item.querySelector('.detail').textContent = detail || '';
}

/**
 * Once a run succeeds the step list is just history, and it pushes the clips off
 * screen. Collapse it to a single summary line the user can expand.
 */
function collapseProgress(collapsed) {
  progressPanel.classList.toggle('collapsed', collapsed);
  const toggle = $('progress-toggle');
  if (toggle) toggle.textContent = collapsed ? 'show steps' : 'hide steps';
}

function stepIcon(state) {
  if (state === 'done') return '✓';
  if (state === 'failed') return '✕';
  if (state === 'active') return '<span class="spin">◐</span>';
  return '○';
}

function addClipCard(clip) {
  resultsPanel.classList.remove('hidden');
  $('empty-state').classList.add('hidden');

  const card = document.createElement('article');
  card.className = 'clip';
  // The #t=0.1 fragment makes the browser seek to a real frame, so the card shows
  // the clip instead of an empty black box.
  card.innerHTML = `
    <video src="${clip.url}#t=0.1" controls preload="metadata" playsinline></video>
    <div class="clip-body">
      <h3 class="clip-title">${escapeHtml(clip.title)}</h3>
      <div class="clip-meta">
        <span class="score ${clip.score >= 70 ? '' : 'mid'}">${clip.score}</span>
        <span>${Math.round(clip.duration)}s</span>
        <span>from ${formatClock(clip.start)}</span>
        <span>${formatBytes(clip.bytes)}</span>
      </div>
      <p class="clip-reason">${escapeHtml(clip.reason)}</p>
      <div class="tags">${clip.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('')}</div>
      <div class="clip-actions">
        <a class="download" href="${clip.url}" download>Download MP4</a>
        <span class="rate">
          <button type="button" class="rate-btn up" data-rate="up" title="Good clip - find more like this">&#9650;</button>
          <button type="button" class="rate-btn down" data-rate="down" title="Bad clip - avoid these">&#9660;</button>
        </span>
      </div>
      <div class="rate-note hidden">
        <input type="text" maxlength="200" placeholder="Why? (optional, but this teaches it most)" />
        <button type="button" class="rate-save">Save</button>
      </div>
    </div>`;

  wireRating(card, clip);
  // Tell the server this clip was taken. The browser still does the download itself.
  card.querySelector('a.download').addEventListener('click', () => {
    fetch(`/api/jobs/${currentJobId}/clips/${clip.index}/downloaded`, { method: 'POST', keepalive: true }).catch(() => {});
  });
  clipGrid.appendChild(card);
  $('results-count').textContent = `${clipGrid.children.length} ready`;
  if (clip.rating) markRated(card, clip.rating);
}

/* ---------- ratings ---------- */

function wireRating(card, clip) {
  const noteRow = card.querySelector('.rate-note');
  const noteInput = noteRow.querySelector('input');

  for (const button of card.querySelectorAll('.rate-btn')) {
    button.addEventListener('click', async () => {
      const rating = button.dataset.rate;
      markRated(card, rating);
      noteRow.classList.remove('hidden');
      noteInput.focus();
      await sendRating(clip, rating, '');
    });
  }

  const save = async () => {
    const current = card.querySelector('.rate-btn.chosen')?.dataset.rate;
    if (!current) return;
    await sendRating(clip, current, noteInput.value);
    noteRow.classList.add('hidden');
  };

  noteRow.querySelector('.rate-save').addEventListener('click', save);
  noteInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') save();
  });
}

function markRated(card, rating) {
  for (const button of card.querySelectorAll('.rate-btn')) {
    button.classList.toggle('chosen', button.dataset.rate === rating);
  }
  card.classList.toggle('rated-down', rating === 'down');
}

async function sendRating(clip, rating, note) {
  try {
    const response = await fetch(`/api/jobs/${currentJobId}/clips/${clip.index}/rating`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating, note }),
    });
    const data = await response.json();
    if (data.feedback) updateLearnedBadge(data.feedback);
  } catch {
    /* a failed rating is not worth interrupting the user over */
  }
}

function updateLearnedBadge(feedback) {
  const hint = $('rating-hint');
  if (!hint) return;
  hint.textContent = feedback.total
    ? `learning from ${feedback.up} kept / ${feedback.down} rejected`
    : 'Rate these and it will learn what you like';
}

function appendLog(message) {
  logBox.textContent += `${message}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

/* ---------- helpers ---------- */

function resetView() {
  clipGrid.innerHTML = '';
  logBox.textContent = '';
  $('meta').innerHTML = '';
  $('results-count').textContent = '';
  resultsPanel.classList.add('hidden');
  chatPanel.classList.add('hidden');
  chatLog.innerHTML = '';
  $('empty-state').classList.add('hidden');
  showError(null);
}

function setBusy(busy) {
  submitButton.disabled = busy;
  submitButton.textContent = busy ? 'Working…' : 'Find clips';
}

function showError(message) {
  if (!message) {
    formError.classList.add('hidden');
    formError.textContent = '';
    return;
  }
  formError.textContent = message;
  formError.classList.remove('hidden');
}

function formatClock(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function formatBytes(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
}

$('progress-toggle').addEventListener('click', () => {
  collapseProgress(!progressPanel.classList.contains('collapsed'));
});

checkHealth().then(restoreLastJob);
