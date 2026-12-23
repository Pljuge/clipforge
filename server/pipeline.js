import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeSource, downloadMedia, probeVideoStream } from './steps/download.js';
import { parseVttFile } from './steps/transcript.js';
import { transcribe, status as whisperStatus } from './steps/whisper.js';
import { findClips } from './steps/analyze.js';
import { renderClip } from './steps/render.js';
import { clock } from './util/time.js';
import { log, setStep, setMeta, addClip, resetClips, finish } from './jobs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORK_DIR = path.join(ROOT, 'work');
export const OUTPUT_DIR = path.join(ROOT, 'output');

export async function runPipeline(job) {
  job.status = 'running';
  const workDir = path.join(WORK_DIR, job.id);
  const outputDir = path.join(OUTPUT_DIR, job.id);

  try {
    // 1. Metadata -------------------------------------------------------------
    setStep(job, 'probe', 'active');
    const meta = await probeSource(job.url);
    setMeta(job, meta);
    log(job, `"${meta.title}" - ${clock(meta.duration)} from ${meta.extractor || 'source'}`);

    const hasCaptions = meta.manualCaptions.length > 0 || meta.autoCaptions.length > 0;
    const whisper = whisperStatus();

    if (!hasCaptions && !whisper.ready) {
      throw new Error(
        'This video has no English captions, and speech-to-text is not set up. ' +
          `ClipForge reads captions to find clip-worthy moments, so it cannot analyze this one. (${whisper.detail})`,
      );
    }

    if (hasCaptions) {
      log(
        job,
        meta.manualCaptions.length > 0
          ? `Found human-written captions (${meta.manualCaptions.join(', ')})`
          : `Found auto-generated captions (${meta.autoCaptions.join(', ')})`,
      );
    } else {
      log(job, `No captions on this video - will transcribe the audio with whisper ${whisper.model}`);
    }
    setStep(job, 'probe', 'done', clock(meta.duration));

    // 2. Download -------------------------------------------------------------
    setStep(job, 'download', 'active');
    const { mediaPath, captionPath } = await downloadMedia({
      url: job.url,
      dir: workDir,
      maxHeight: job.options.maxHeight,
      onProgress: (pct) => setStep(job, 'download', 'active', `${pct}%`),
      onLog: () => {},
    });
    const source = await probeVideoStream(mediaPath);
    log(job, `Downloaded ${source.width}x${source.height} video`);
    setStep(job, 'download', 'done', `${source.width}x${source.height}`);

    // 3. Transcript -----------------------------------------------------------
    // Captions when they exist, whisper when they do not. Both end up as the same
    // { words, segments } shape, so nothing downstream knows the difference.
    setStep(job, 'transcript', 'active');
    let transcriptPath = captionPath;
    let fromAudio = false;

    if (!transcriptPath) {
      if (!whisper.ready) {
        throw new Error('yt-dlp downloaded the video but no caption file came with it.');
      }
      setStep(job, 'transcript', 'active', 'transcribing audio');
      transcriptPath = await transcribe({
        mediaPath,
        workDir,
        onProgress: (pct) => setStep(job, 'transcript', 'active', `transcribing ${pct}%`),
        onLog: (message) => log(job, message),
      });
      fromAudio = true;
    }

    const { words, segments, hasWordTimings } = parseVttFile(transcriptPath, {
      // Whisper emits one word per cue, so identical neighbours are real words,
      // not the rolling duplicates YouTube produces.
      dedupeRepeats: !fromAudio,
    });
    if (words.length < 40) {
      throw new Error(`Only ${words.length} words of transcript were recovered - too little to analyze.`);
    }
    log(
      job,
      `Transcript: ${words.length} words, ${segments.length} phrases` +
        (fromAudio
          ? ' transcribed from audio'
          : hasWordTimings
            ? ' with word-level timings'
            : ' (timings estimated per phrase)'),
    );
    setStep(job, 'transcript', 'done', `${words.length} words${fromAudio ? ' (from audio)' : ''}`);

    // Held for the chat panel, which re-selects and re-cuts without downloading
    // the video a second time.
    job.transcript = { words, segments };
    job.media = { path: mediaPath, source, workDir, outputDir };

    // 4. Analysis -------------------------------------------------------------
    setStep(job, 'analyze', 'active', job.options.provider);
    const clips = await findClips({
      provider: job.options.provider,
      segments,
      meta: { ...meta, duration: source.duration || meta.duration },
      count: job.options.clipCount,
      brief: job.options.brief,
      onLog: (message) => log(job, message),
    });
    if (clips.length === 0) {
      throw new Error(
        job.options.brief
          ? 'Nothing in this video matched your brief closely enough to clip. Try describing it more loosely.'
          : 'The analyzer did not find any moments strong enough to clip in this video.',
      );
    }
    log(job, `Selected ${clips.length} clips, scores ${clips.map((c) => c.score).join(', ')}`);
    setStep(job, 'analyze', 'done', `${clips.length} clips`);

    // 5. Render ---------------------------------------------------------------
    await renderAll(job, clips);

    log(job, `Done. Clips are in output/${job.id}`);
    finish(job, null);
  } catch (error) {
    log(job, `Error: ${error.message}`);
    finish(job, error);
    // Only a failed run cleans up immediately; a successful one keeps its source
    // so the chat panel can re-cut. Old sources are pruned in pruneWorkDirs().
    if (job.options.keepSource === false) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

/** Render every clip in order, streaming each one to the browser as it lands. */
async function renderAll(job, clips) {
  const { path: mediaPath, source, outputDir } = job.media;
  const { words } = job.transcript;

  setStep(job, 'render', 'active', `0/${clips.length}`);
  fs.mkdirSync(outputDir, { recursive: true });

  for (let i = 0; i < clips.length; i += 1) {
    setStep(job, 'render', 'active', `${i}/${clips.length}`);
    const rendered = await renderClip({
      clip: clips[i],
      index: i,
      mediaPath,
      words,
      source,
      outputDir,
      layout: job.options.layout,
      captionStyle: job.options.captionStyle,
      uppercase: job.options.uppercase,
      onLog: (message) => log(job, message),
    });

    addClip(job, {
      ...clips[i],
      ...rendered,
      index: i,
      url: `/clips/${job.id}/${encodeURIComponent(rendered.fileName)}`,
    });
  }

  setStep(job, 'render', 'done', `${clips.length} clips`);
  writeManifest(job, outputDir);
}

/**
 * Re-run selection against a new brief and replace the clips, reusing the video
 * and transcript already on disk. Driven by the chat panel.
 */
export async function reselect(job, { brief, count }) {
  if (!job.transcript || !job.media) {
    throw new Error('This job no longer has its transcript loaded. Run the video again to use chat.');
  }
  if (!fs.existsSync(job.media.path)) {
    throw new Error('The downloaded video for this job has been cleaned up. Run it again to re-cut.');
  }

  job.status = 'running';
  job.options.brief = brief;
  setStep(job, 'analyze', 'active', 'rethinking');
  log(job, `Re-selecting clips for: "${brief}"`);

  try {
    const clips = await findClips({
      provider: job.options.provider,
      segments: job.transcript.segments,
      meta: { ...job.meta, duration: job.media.source.duration || job.meta.duration },
      count: count || job.options.clipCount,
      brief,
      onLog: (message) => log(job, message),
    });

    if (clips.length === 0) {
      throw new Error('Nothing in this video matched that closely enough to clip.');
    }

    // Drop the previous cut entirely - stale files would confuse the folder.
    fs.rmSync(job.media.outputDir, { recursive: true, force: true });
    resetClips(job);

    log(job, `Re-selected ${clips.length} clips, scores ${clips.map((c) => c.score).join(', ')}`);
    setStep(job, 'analyze', 'done', `${clips.length} clips`);

    await renderAll(job, clips);
    finish(job, null);
    return clips.length;
  } catch (error) {
    log(job, `Error: ${error.message}`);
    finish(job, error);
    throw error;
  }
}

/**
 * Keep disk use bounded: only the most recent few jobs keep their downloaded
 * source video, since that is all the chat panel can re-cut from anyway.
 */
export function pruneWorkDirs(keep = 3) {
  if (!fs.existsSync(WORK_DIR)) return;

  const dirs = fs
    .readdirSync(WORK_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const full = path.join(WORK_DIR, entry.name);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const dir of dirs.slice(keep)) {
    fs.rmSync(dir.full, { recursive: true, force: true });
  }
}

/** A sidecar JSON so the titles, hooks, and tags survive outside the browser. */
function writeManifest(job, outputDir) {
  const manifest = {
    source: job.url,
    title: job.meta?.title,
    channel: job.meta?.uploader,
    generatedAt: new Date().toISOString(),
    options: job.options,
    clips: job.clips.map((clip) => ({
      file: clip.fileName,
      title: clip.title,
      hook: clip.hook,
      summary: clip.summary,
      score: clip.score,
      reason: clip.reason,
      tags: clip.tags,
      sourceStart: Number(clip.start.toFixed(2)),
      sourceEnd: Number(clip.end.toFixed(2)),
      seconds: Number(clip.duration.toFixed(2)),
    })),
  };
  fs.writeFileSync(path.join(outputDir, 'clips.json'), JSON.stringify(manifest, null, 2), 'utf8');
}
