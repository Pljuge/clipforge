#!/usr/bin/env node
/**
 * The publisher. Everything it can do to YouTube goes through here.
 *
 *   node publisher/cli.js whoami                       which channel am I posting to
 *   node publisher/cli.js queue                        clips downloaded AND upvoted
 *   node publisher/cli.js queue --all                  everything, including half-signals
 *   node publisher/cli.js show <key>                   one clip's full metadata
 *   node publisher/cli.js upload <key> --meta d.json   upload one, as private
 *   node publisher/cli.js upload-all --meta b.json     upload every ready clip
 *   node publisher/cli.js upload-all --meta b.json --public      upload and publish
 *   node publisher/cli.js upload-all --meta b.json --at 0,10,15  schedule by minute offsets
 *   node publisher/cli.js upload-all --meta b.json --dry-run     check without uploading
 *   node publisher/cli.js update <videoId> --meta d.json         rewrite title/desc/tags
 *   node publisher/cli.js public <videoId>             make it public
 *   node publisher/cli.js log                          what has gone up
 *
 * One draft is JSON: { title, description, tags, categoryId }.
 * A batch is an array of those, each with the "key" it belongs to.
 *
 * Uploads stay PRIVATE unless you add --public or a schedule (--at, --every,
 * --spread). A public upload is sent as private and flipped straight after.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { readyEntries, allEntries } from '../server/publish-queue.js';
import { uploadVideo, updateVideo, makePublic, myChannel, isAuthorised, getVideo } from './youtube.js';
import * as log from './log.js';

/** YouTube's own limits. Hitting one is a 400 with a vague message, so check first. */
const LIMITS = { title: 100, description: 5000, tagsTotal: 500 };

const [, , command, ...rest] = process.argv;
const { flags, positional } = parseArgs(rest);

/**
 * Private by default: a public upload cannot be un-seen, so publishing has to be
 * asked for, either with --public or by giving the batch a schedule.
 *
 * The upload itself is always sent as private and flipped afterwards, because
 * YouTube may pin uploads from unverified API projects to private. That way a
 * refused flip costs you a click in YouTube Studio rather than a failed upload.
 */
const GO_PUBLIC = ['public', 'at', 'every', 'spread'].some((name) => flags[name] !== undefined);

const commands = {
  whoami,
  queue,
  show,
  upload,
  'upload-all': uploadAll,
  update,
  public: goPublic,
  log: showLog,
};

const run = commands[command];
if (!run) {
  console.error(
    `Unknown command "${command || ''}". One of: ${Object.keys(commands).join(', ')}.\n` +
      'See the comment at the top of publisher/cli.js.',
  );
  process.exit(1);
}

run().catch((error) => {
  console.error(`\n  ${error.message}\n`);
  process.exitCode = 1;
});

/* ---------- commands ---------- */

async function whoami() {
  if (!isAuthorised()) {
    console.log('Not authorised yet. Run: node publisher/auth.js');
    return;
  }
  const channel = await myChannel();
  console.log(JSON.stringify(channel, null, 2));
}

async function queue() {
  const showAll = flags.all !== undefined;
  const entries = showAll ? allEntries() : readyEntries();
  const done = log.publishedKeys();

  const rows = entries.map((entry) => ({
    key: entry.key,
    title: entry.clip.title,
    seconds: entry.seconds,
    score: entry.clip.score,
    downloaded: Boolean(entry.downloadedAt),
    rating: entry.rating,
    ready: Boolean(entry.downloadedAt) && entry.rating === 'up',
    alreadyPublished: done.has(entry.key),
    fileExists: fs.existsSync(entry.filePath),
    source: entry.source.title,
    note: entry.ratingNote,
  }));

  const pending = rows.filter((row) => row.ready && !row.alreadyPublished);
  console.log(
    JSON.stringify({ waiting: pending.length, entries: rows }, null, 2),
  );
}

async function show() {
  const entry = requireEntry(positional[0]);
  console.log(JSON.stringify(entry, null, 2));
}

/**
 * Why this clip cannot go up, or null if it can. Returned rather than thrown so
 * a batch can skip one clip and carry on with the rest.
 */
function unusableReason(entry) {
  if (log.publishedKeys().has(entry.key) && flags.again === undefined) {
    const existing = log.find(entry.key);
    return `already on YouTube as ${existing.videoId} (${existing.url}) - use \`update\` to fix its metadata`;
  }
  if (!entry.downloadedAt || entry.rating !== 'up') {
    return `not ready: downloaded=${Boolean(entry.downloadedAt)}, rating=${
      entry.rating || 'none'
    } - the publisher needs both`;
  }
  if (!fs.existsSync(entry.filePath)) {
    return `the clip file is gone (${entry.filePath}) - re-cut it in ClipForge`;
  }
  return null;
}

/**
 * The upload itself, plus the log write. Shared by `upload` and `upload-all`.
 *
 * `publishAt` hands the spacing to YouTube: the video is uploaded private now
 * and goes live by itself at that moment. That is better than a local timer,
 * which needs the machine awake and running.
 */
async function uploadEntry(entry, snippet, { quiet = false, publishAt = null } = {}) {
  const result = await uploadVideo({
    filePath: entry.filePath,
    snippet,
    status: {
      privacyStatus: 'private',
      selfDeclaredMadeForKids: false,
      embeddable: true,
      // publishAt is only honoured on a private video, which is what every
      // upload starts as anyway.
      ...(publishAt ? { publishAt } : {}),
    },
    onProgress: (message) => {
      if (!quiet) console.error(`  ${message}`);
    },
  });

  if (publishAt) {
    result.scheduledFor = publishAt;
    result.privacy = 'scheduled';
  }

  log.record({
    key: entry.key,
    videoId: result.videoId,
    url: result.url,
    privacy: result.privacy,
    metadata: snippet,
    sourceTitle: entry.source.title,
    filePath: entry.filePath,
  });

  // A scheduled video must stay private until its publishAt, so never flip it.
  if (GO_PUBLIC && !publishAt) {
    if (!quiet) console.error('  making it public');
    try {
      const live = await makePublic(result.videoId);
      log.setPrivacy(result.videoId, live.privacy);
      result.privacy = live.privacy;
      result.shortsUrl = `https://www.youtube.com/shorts/${result.videoId}`;
    } catch (error) {
      // The video is uploaded and safe; only the visibility flip failed. Say so
      // rather than letting it read as a fully successful publish.
      result.publishWarning = `Uploaded, but could not be made public: ${error.message}`;
    }
  }

  // Tags last, and only after the visibility flip.
  //
  // Tags handed to videos.insert are often silently discarded - all of them, no
  // error, on a video that reports success. Re-applying them through
  // videos.update fixes that, but only if nothing writes to the video after: a
  // status update landing on top of a not-yet-committed tag write wipes it
  // again, which reads as a successful re-apply followed by zero tags. Doing
  // this last, then verifying, is what makes it stick.
  if (snippet.tags?.length) {
    try {
      let kept = (await getVideo(result.videoId, 'snippet'))?.snippet?.tags?.length || 0;

      // Two separate things go wrong here and they look identical: the write is
      // genuinely lost, or it landed but is not readable yet. So we re-apply and
      // wait a little longer each round, and only believe a read that agrees.
      // In practice this settles on the first or second attempt.
      for (let attempt = 1; kept < snippet.tags.length && attempt <= 4; attempt += 1) {
        await updateVideo({ videoId: result.videoId, snippet: { tags: snippet.tags } });
        result.tagsReapplied = true;
        await new Promise((settle) => setTimeout(settle, attempt * 3000));
        kept = (await getVideo(result.videoId, 'snippet'))?.snippet?.tags?.length || 0;
      }

      if (kept < snippet.tags.length) {
        result.tagWarning = `YouTube kept only ${kept} of ${snippet.tags.length} tags after four attempts. Re-run: node publisher/cli.js update ${result.videoId} --meta <draft.json>`;
      }
    } catch (error) {
      result.tagWarning = `Could not confirm the tags landed: ${error.message}`;
    }
  }

  return result;
}

/**
 * Upload every ready clip in one run.
 *
 * The batch file is an array of drafts, each carrying the queue key it belongs
 * to: [{ key, title, description, tags, categoryId }, ...]
 *
 * Every draft is validated before anything is uploaded, so a typo in the last
 * one does not leave you with half a batch on the channel. After that, each
 * upload is independent: one failure is reported and the rest continue, because
 * the common failure is a single pruned file, not a broken run.
 */
async function uploadAll() {
  const file = flags.meta;
  if (!file) throw new Error('Pass the batch of drafts with --meta <file.json>.');
  if (!fs.existsSync(file)) throw new Error(`No batch file at ${file}.`);

  let batch;
  try {
    batch = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(batch)) {
    throw new Error('The batch file must be an array of drafts, each with a "key".');
  }
  if (!batch.length) {
    console.log(JSON.stringify({ uploaded: [], skipped: [], failed: [] }, null, 2));
    return;
  }

  // Validate everything first. Nothing is uploaded until all of it passes.
  const planned = [];
  const skipped = [];

  for (const draft of batch) {
    if (!draft?.key) throw new Error('Every draft in the batch needs a "key".');
    const entry = allEntries().find((candidate) => candidate.key === draft.key);
    if (!entry) throw new Error(`No queued clip with key "${draft.key}".`);

    const reason = unusableReason(entry);
    if (reason) {
      skipped.push({ key: draft.key, title: entry.clip.title, reason });
      continue;
    }

    let snippet;
    try {
      const checked = validateDraft(draft);
      snippet = {
        title: checked.title,
        description: checked.description,
        tags: checked.tags,
        categoryId: String(checked.categoryId || '24'),
      };
    } catch (error) {
      throw new Error(`Draft for "${draft.key}" is not valid: ${error.message}`);
    }

    planned.push({ entry, snippet });
  }

  if (flags['dry-run'] !== undefined) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          wouldBePublic: GO_PUBLIC,
          wouldUpload: planned.map((p) => ({ key: p.entry.key, snippet: p.snippet })),
          skipped,
        },
        null,
        2,
      ),
    );
    return;
  }

  // 100 uploads a day, in their own bucket. Worth saying before, not after.
  if (planned.length > 100) {
    throw new Error(
      `That batch is ${planned.length} clips and YouTube allows 100 uploads a day. Split it.`,
    );
  }

  // Three ways to space a batch out, all using YouTube's own publishAt so the
  // videos go live on their own without this machine being awake.
  //
  //   --every N    fixed, N hours between each
  //   --spread N   random, between MIN_GAP and N MINUTES between each
  //   --at a,b,c   explicit MINUTE offsets from now, one per clip, in order
  //
  // `node analyst/cadence.js @SomeChannel` shows how a channel you admire spaces
  // its uploads, and whether posting in bursts is hurting yours.
  const everyHours = Number(flags.every) > 0 ? Number(flags.every) : 0;
  const spreadMax = Number(flags.spread) > 0 ? Number(flags.spread) : 0;

  // Offsets are absolute from now, not gaps: "0,10,15" is the third clip at
  // 15 minutes, not at 25. An offset of 0 means publish immediately.
  const atOffsets = String(flags.at || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map(Number);

  if (flags.at !== undefined) {
    if (atOffsets.length === 0 || atOffsets.some((n) => !Number.isFinite(n) || n < 0)) {
      throw new Error(`--at needs comma-separated minute offsets, e.g. --at 0,10,15,30. Got "${flags.at}".`);
    }
    if (atOffsets.length < planned.length) {
      throw new Error(
        `--at lists ${atOffsets.length} time${atOffsets.length === 1 ? '' : 's'} but ${planned.length} clips are ready. ` +
          `Give one offset per clip, in order.`,
      );
    }
    // Out-of-order offsets publish in an order that does not match the batch,
    // which is never what was meant.
    for (let i = 1; i < Math.min(atOffsets.length, planned.length); i += 1) {
      if (atOffsets[i] <= atOffsets[i - 1]) {
        throw new Error(
          `--at offsets must increase: ${atOffsets[i]} comes after ${atOffsets[i - 1]} in the list but is not later.`,
        );
      }
    }
  }

  /** Never schedule two closer than this, or "random" produces near-simultaneous pairs. */
  const MIN_GAP = 10;

  const uploaded = [];
  const failed = [];
  let offsetMinutes = 0;

  for (const [index, { entry, snippet }] of planned.entries()) {
    let publishAt = null;
    if (atOffsets.length) {
      const minutes = atOffsets[index];
      if (minutes > 0) publishAt = new Date(Date.now() + minutes * 6e4).toISOString();
    } else if (index > 0 && everyHours) {
      publishAt = new Date(Date.now() + index * everyHours * 36e5).toISOString();
    } else if (index > 0 && spreadMax) {
      const low = Math.min(MIN_GAP, spreadMax);
      const gap = low + Math.floor(Math.random() * (spreadMax - low + 1));
      offsetMinutes += gap;
      publishAt = new Date(Date.now() + offsetMinutes * 6e4).toISOString();
    }
    const when = publishAt ? ` -> ${publishAt.slice(0, 16).replace('T', ' ')}Z` : '';
    console.error(`  [${index + 1}/${planned.length}] ${snippet.title}${when}`);
    try {
      const result = await uploadEntry(entry, snippet, { quiet: true, publishAt });
      uploaded.push({
        key: entry.key,
        videoId: result.videoId,
        url: result.url,
        title: snippet.title,
        privacy: result.privacy,
        ...(result.scheduledFor ? { scheduledFor: result.scheduledFor } : {}),
        ...(result.tagsReapplied ? { tagsReapplied: true } : {}),
        ...(result.tagWarning ? { tagWarning: result.tagWarning } : {}),
        ...(result.publishWarning ? { publishWarning: result.publishWarning } : {}),
      });
    } catch (error) {
      failed.push({ key: entry.key, title: snippet.title, error: error.message });
      // A spent quota or a hit upload cap fails every remaining clip the same
      // way; stop asking rather than burning calls on certain failures.
      if (/quota|daily upload limit|invalid_grant|not signed in|refresh the YouTube token/i.test(error.message)) {
        failed.push(
          ...planned.slice(index + 1).map((rest) => ({
            key: rest.entry.key,
            title: rest.snippet.title,
            error: 'not attempted - the previous failure would stop this one too',
          })),
        );
        break;
      }
    }
  }

  console.log(JSON.stringify({ uploaded, skipped, failed }, null, 2));
}

async function upload() {
  const entry = requireEntry(positional[0]);

  const reason = unusableReason(entry);
  if (reason) throw new Error(`"${entry.clip.title}" cannot be uploaded: ${reason}.`);

  const draft = readDraft();
  const snippet = {
    title: draft.title,
    description: draft.description,
    tags: draft.tags,
    categoryId: String(draft.categoryId || '24'),
  };

  if (flags['dry-run'] !== undefined) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          wouldUpload: entry.filePath,
          megabytes: Number((entry.bytes / 1e6).toFixed(1)),
          seconds: entry.seconds,
          snippet,
          privacyStatus: GO_PUBLIC ? 'public' : 'private',
        },
        null,
        2,
      ),
    );
    return;
  }

  const result = await uploadEntry(entry, snippet);
  console.log(JSON.stringify({ ...result, key: entry.key, snippet }, null, 2));
}

async function update() {
  const videoId = requireVideoId();
  const draft = readDraft({ partial: true });

  const before = log.find(videoId)?.metadata || null;
  const result = await updateVideo({ videoId, snippet: draft });

  log.addCorrection(videoId, {
    note: flags.note || '',
    before,
    after: draft,
  });

  console.log(JSON.stringify(result, null, 2));
}

async function goPublic() {
  const videoId = requireVideoId();

  // Until the API project passes YouTube's compliance audit, everything it
  // uploads is pinned to private and the API will not lift that - but you still
  // can, by hand, in YouTube Studio. --studio records that you did, so the log
  // does not keep insisting a live video is private.
  if (flags.studio !== undefined) {
    const entry = log.setPrivacy(videoId, 'public');
    if (!entry) throw new Error(`${videoId} is not in the publisher's log, so there is nothing to update.`);
    console.log(JSON.stringify({ videoId, privacy: 'public', via: 'youtube studio', url: entry.url }, null, 2));
    return;
  }

  try {
    const result = await makePublic(videoId);
    log.setPrivacy(videoId, result.privacy);
    console.log(
      JSON.stringify({ ...result, shortsUrl: `https://www.youtube.com/shorts/${videoId}` }, null, 2),
    );
  } catch (error) {
    throw new Error(
      `${error.message}\n\n` +
        '  If this is the unaudited-project restriction, the API cannot lift it. Open\n' +
        `  https://studio.youtube.com/video/${videoId}/edit , set visibility to Public\n` +
        `  yourself, then run:  node publisher/cli.js public ${videoId} --studio`,
    );
  }
}

async function showLog() {
  console.log(JSON.stringify(log.all(), null, 2));
}

/* ---------- helpers ---------- */

function requireEntry(key) {
  if (!key) throw new Error('Which clip? Pass the key from `node publisher/cli.js queue`.');
  const entry = allEntries().find((candidate) => candidate.key === key);
  if (!entry) {
    throw new Error(`No queued clip with key "${key}". Run \`node publisher/cli.js queue --all\`.`);
  }
  return entry;
}

function requireVideoId() {
  const videoId = positional[0];
  if (!videoId) throw new Error('Which video? Pass the YouTube video id.');
  return videoId;
}

/**
 * Read and check the drafted metadata. Every one of these limits is something
 * YouTube rejects with an unhelpful 400, so we say what is actually wrong.
 */
function readDraft({ partial = false } = {}) {
  const file = flags.meta;
  if (!file) throw new Error('Pass the drafted metadata with --meta <file.json>.');
  if (!fs.existsSync(file)) throw new Error(`No draft file at ${file}.`);

  let draft;
  try {
    draft = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }

  return validateDraft(draft, { partial });
}

function validateDraft(draft, { partial = false } = {}) {
  const out = {};

  if (draft.title !== undefined || !partial) {
    const title = String(draft.title || '').trim();
    if (!title) throw new Error('The draft has no title.');
    if (title.length > LIMITS.title) {
      throw new Error(`Title is ${title.length} characters; YouTube allows ${LIMITS.title}.`);
    }
    if (title.includes('<') || title.includes('>')) {
      throw new Error('YouTube rejects < and > in titles.');
    }
    out.title = title;
  }

  if (draft.description !== undefined || !partial) {
    const description = String(draft.description || '');
    if (description.length > LIMITS.description) {
      throw new Error(
        `Description is ${description.length} characters; YouTube allows ${LIMITS.description}.`,
      );
    }
    out.description = description;
  }

  if (draft.tags !== undefined || !partial) {
    const tags = (Array.isArray(draft.tags) ? draft.tags : [])
      .map((tag) => String(tag).trim())
      .filter(Boolean);
    // YouTube counts the tags as one joined string, quotes included for any tag
    // containing a space. This is the check that actually matches their limit.
    const cost = tags.reduce(
      (total, tag) => total + tag.length + (tag.includes(' ') ? 3 : 1),
      0,
    );
    if (cost > LIMITS.tagsTotal) {
      throw new Error(
        `Those tags come to about ${cost} characters; YouTube allows ${LIMITS.tagsTotal} across all tags. Drop a few.`,
      );
    }
    out.tags = tags;
  }

  if (draft.categoryId !== undefined) out.categoryId = String(draft.categoryId);

  return out;
}

/**
 * A flag's value is consumed by that flag, so `upload --meta d.json KEY` finds
 * KEY rather than treating d.json as the key. Order should not matter here -
 * getting it wrong would mean uploading the wrong clip.
 */
function parseArgs(argv) {
  // These never take a value, so `--public KEY` must leave KEY alone.
  const SWITCHES = new Set(['public', 'dry-run', 'all', 'again', 'studio']);
  const flags = {};
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const argument = argv[i];
    if (!argument.startsWith('--')) {
      positional.push(argument);
      continue;
    }

    const name = argument.slice(2);
    const next = argv[i + 1];
    if (!SWITCHES.has(name) && next !== undefined && !next.startsWith('--')) {
      flags[name] = next;
      i += 1;
    } else {
      flags[name] = true;
    }
  }

  return { flags, positional };
}
