/**
 * The YouTube Data API v3, in as little code as it takes.
 *
 * No SDK: this is fetch, an OAuth refresh token, and a resumable upload. The
 * whole surface the publisher needs is four calls - who am I, upload, edit, go public.
 *
 * Credentials live in two places and neither is in the repo:
 *   .env                     YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET
 *   data/publisher/token.json   the refresh token, written by `node publisher/auth.js`
 * data/ is already gitignored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOKEN_FILE = path.join(ROOT, 'data', 'publisher', 'token.json');

export const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube',
  // Read-only, and only for the analyst: impressions, click-through rate, retention
  // and traffic sources. None of it is writable, so this grants no new power to
  // change anything on the channel.
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function credentials() {
  const clientId = process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      'YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET are missing from .env. See docs/YOUTUBE.md.',
    );
  }
  return { clientId, clientSecret };
}

export function loadToken() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function saveToken(token) {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(token, null, 2), 'utf8');
}

export function isAuthorised() {
  return Boolean(loadToken()?.refresh_token);
}

/**
 * A fresh access token. They last an hour, so rather than track expiry across
 * separate CLI invocations we just spend the refresh token every time - it is
 * one cheap request and it cannot drift out of sync.
 */
export async function accessToken() {
  const token = loadToken();
  if (!token?.refresh_token) {
    throw new Error('Not signed in to YouTube yet. Run: node publisher/auth.js');
  }
  const { clientId, clientSecret } = credentials();

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: token.refresh_token,
      grant_type: 'refresh_token',
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(
      `Could not refresh the YouTube token (${data.error || response.status}): ${
        data.error_description ||
        'the authorisation may have been revoked - re-run node publisher/auth.js'
      }`,
    );
  }
  return data.access_token;
}

async function api(url, { method = 'GET', body, token } = {}) {
  const auth = token || (await accessToken());
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${auth}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(explain(data, response.status));
  return data;
}

/**
 * Google's errors are nested and the useful sentence is usually the innermost
 * one. Quota is worth naming outright because there are two separate buckets and
 * the message does not say which one you hit: uploads are metered in their own
 * Video Uploads bucket, capped at 100 calls a day, while everything else spends
 * the general 10,000/day quota.
 */
function explain(data, status) {
  const detail = data?.error?.errors?.[0];
  const reason = detail?.reason || '';
  const message = data?.error?.message || detail?.message || `HTTP ${status}`;

  if (reason === 'quotaExceeded') {
    return 'YouTube API quota exhausted for today. Uploads have their own bucket, capped at 100 a day; other calls share a 10,000-unit daily quota. Both reset at midnight Pacific.';
  }
  if (reason === 'youtubeSignupRequired') {
    return 'That Google account has no YouTube channel yet. Create one at youtube.com first, then re-run node publisher/auth.js.';
  }
  if (reason === 'uploadLimitExceeded') {
    // Phone verification lifts other limits, but not a day's count already spent.
    return "This channel has hit its daily upload limit. It resets with time, roughly 24 hours after the uploads that used it up. The clips stay queued; try again tomorrow.";
  }
  return `${message}${reason ? ` (${reason})` : ''}`;
}

/** One video as YouTube currently holds it. Used to check an upload landed intact. */
export async function getVideo(videoId, parts = 'snippet,status') {
  const data = await api(`${API}/videos?part=${parts}&id=${videoId}`);
  return data.items?.[0] || null;
}

/** Which channel the saved token actually posts to. Always worth confirming. */
export async function myChannel() {
  const data = await api(`${API}/channels?part=snippet,statistics&mine=true`);
  const channel = data.items?.[0];
  if (!channel) throw new Error('That account has no YouTube channel.');
  return {
    id: channel.id,
    title: channel.snippet?.title || '',
    customUrl: channel.snippet?.customUrl || '',
    subscribers: channel.statistics?.subscriberCount ?? '0',
    videos: channel.statistics?.videoCount ?? '0',
  };
}

/**
 * Resumable upload. Two requests: one to open a session with the metadata and
 * declare the size, one to send the bytes. Resumable rather than multipart
 * because a truncated multipart upload can be accepted and then fail to
 * process, which looks like success until you check the video hours later.
 */
export async function uploadVideo({ filePath, snippet, status, onProgress }) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`The clip is gone from disk: ${filePath}`);
  }
  const bytes = fs.statSync(filePath).size;
  const token = await accessToken();

  onProgress?.(`opening upload session (${(bytes / 1e6).toFixed(1)} MB)`);
  const start = await fetch(`${UPLOAD}?uploadType=resumable&part=snippet,status`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Upload-Content-Length': String(bytes),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify({ snippet, status }),
  });

  if (!start.ok) {
    const text = await start.text();
    throw new Error(explain(text ? JSON.parse(text) : {}, start.status));
  }

  const session = start.headers.get('location');
  if (!session) throw new Error('YouTube accepted the metadata but gave no upload URL.');

  onProgress?.('sending the file');
  const response = await fetch(session, {
    method: 'PUT',
    headers: { 'Content-Length': String(bytes), 'Content-Type': 'video/mp4' },
    body: fs.readFileSync(filePath),
  });

  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(explain(data, response.status));

  return {
    videoId: data.id,
    url: `https://www.youtube.com/watch?v=${data.id}`,
    shortsUrl: `https://www.youtube.com/shorts/${data.id}`,
    privacy: data.status?.privacyStatus,
    uploadStatus: data.status?.uploadStatus,
  };
}

/**
 * Rewrite a video's title, description or tags after the fact.
 *
 * videos.update replaces the whole snippet rather than merging, so a partial
 * update silently wipes the fields you left out. We always read the current
 * snippet first and write it back with the changes folded in.
 */
export async function updateVideo({ videoId, snippet = {}, privacyStatus }) {
  const token = await accessToken();
  const current = await api(`${API}/videos?part=snippet,status&id=${videoId}`, { token });
  const video = current.items?.[0];
  if (!video) throw new Error(`No video with id ${videoId} on this channel.`);

  const parts = [];
  const body = { id: videoId };

  if (Object.keys(snippet).length) {
    parts.push('snippet');
    body.snippet = { ...video.snippet, ...snippet };
    // categoryId is required on every snippet write, even an unrelated one.
    body.snippet.categoryId = snippet.categoryId || video.snippet.categoryId || '24';
  }
  if (privacyStatus) {
    parts.push('status');
    body.status = { ...video.status, privacyStatus };
  }
  if (!parts.length) throw new Error('Nothing to update.');

  const data = await api(`${API}/videos?part=${parts.join(',')}`, {
    method: 'PUT',
    body,
    token,
  });

  // Only report fields whose part we actually asked for. A status-only update
  // returns no snippet, and reporting `tags: []` there reads as data loss.
  return {
    videoId: data.id,
    ...(body.snippet
      ? { title: data.snippet?.title, tags: data.snippet?.tags || [] }
      : {}),
    privacy: data.status?.privacyStatus,
    url: `https://www.youtube.com/watch?v=${data.id}`,
  };
}

export function makePublic(videoId) {
  return updateVideo({ videoId, privacyStatus: 'public' });
}
