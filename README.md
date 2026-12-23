# ClipForge

[![CI](https://github.com/Pljuge/clipforge/actions/workflows/ci.yml/badge.svg)](https://github.com/Pljuge/clipforge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 20+](https://img.shields.io/badge/node-20%2B-339933)

**Turn a long video into short vertical clips, on your own computer.**

Paste a YouTube link. ClipForge reads what was said, picks the moments that work
on their own, and gives you ready-to-post 1080×1920 MP4s with word-by-word
highlighted captions. It is a free, self-hosted alternative to tools like Opus
Clip, and it works with no account, no API key and no AI model at all.

When you are ready, it can also **upload to your own YouTube channel, schedule the videos
and track how they do**.

![ClipForge showing four finished clips cut from a NASA interview](docs/screenshot.jpg)

## Start here

| Step | Guide |
|---|---|
| **1. Make clips** | [Quick start](#quick-start) below. Takes a few minutes. |
| **2. Automate YouTube** (optional) | [YouTube automation](docs/YOUTUBE.md). About 15 minutes of setup. |
| **3. See how it was made** | [How I built it](docs/HOW-I-BUILT-IT.md): the order, the prompts and the mistakes |

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Using it](#using-it)
- [Choosing an analyzer](#choosing-an-analyzer)
- [Speech-to-text (optional)](#speech-to-text-optional)
- [YouTube automation (optional)](#youtube-automation-optional)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Project layout](#project-layout)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [Privacy, security and legal](#privacy-security-and-legal)

## Features

- **Three ways to pick clips:** a local LLM through Ollama, the Claude API, or a
  built-in scorer that needs no AI.
- **Karaoke captions** burned in, timed word by word.
- **Two framings:** centre crop, or the full frame over a blurred background.
- **Tell it what to look for** in plain English, such as "moments where the guest
  disagrees with the host".
- **Chat about the video** and ask for different clips. It re-cuts without
  downloading again.
- **Rate clips up or down** and your ratings steer future picks.
- **Local speech-to-text** with whisper.cpp for videos that have no captions.
- **Live progress** in the browser while it works.
- **YouTube automation:** upload, schedule and track clips on your own channel.

## Quick start

### Requirements

| | |
|---|---|
| **Node.js** | 20 or newer, from [nodejs.org](https://nodejs.org) |
| **Python** | 3.10 or newer, **macOS and Linux only** (yt-dlp needs it) |
| **System** | Windows x64, macOS, or Linux x64 |
| **Disk** | About 500 MB, plus room for your videos |

ffmpeg and yt-dlp are downloaded for you during install.

### Windows

1. Install [Node.js](https://nodejs.org) (the LTS version).
2. Download this project with **Code → Download ZIP** and extract it, or clone it.
3. Double-click **`start.bat`**. The first run downloads about 500 MB and can take a
   few minutes. Wait for "ClipForge running".
4. Open <http://localhost:5177>.

Prefer a terminal? In PowerShell:

```powershell
git clone https://github.com/Pljuge/clipforge.git
cd clipforge
$env:YOUTUBE_DL_SKIP_PYTHON_CHECK = 1
npm install
npm start
```

### macOS and Linux

```bash
git clone https://github.com/Pljuge/clipforge.git
cd clipforge
npm install
npm start
```

Then open <http://localhost:5177>. Press `Ctrl+C` in the terminal to stop it.

## Using it

1. Paste a video link.
2. Optionally describe what you want in **What should it look for?**
3. Press **Find clips** and watch the progress.
4. Play, rate and download the clips. They are also saved in `output/<job-id>/`,
   with a `clips.json` holding every title, score, tag and source timestamp.

| Option | Choices |
|---|---|
| Clips to find | 1 to 12. You get fewer if fewer are good enough. |
| Framing | **Centre crop** suits a person talking. **Blurred background** suits slides and screen recordings. |
| Captions | Karaoke highlight, plain white, or none |
| Source quality | Up to 720p, 1080p or 1440p |

**About ratings:** nothing is trained. Once you have rated three clips, your
recent ratings and notes are included in the prompt for the next video, or used
as word weights by the built-in scorer. They are stored in `data/feedback.json`;
delete that file to start over.

## Choosing an analyzer

The analyzer decides which moments become clips. Everything else is identical.

| Analyzer | Setup | Cost | Quality |
|---|---|---|---|
| **Heuristic** (default) | None | Free | Basic. Finds cleanly bounded moments from speech patterns, but does not understand them. Titles need rewriting. |
| **Ollama** | Install Ollama and a model | Free | Good. Understands what is being said. |
| **Claude API** | API key | Paid per use | Best titles and judgement. |

### Ollama

1. Install [Ollama](https://ollama.com).
2. Download a model:

   ```bash
   ollama pull qwen2.5:14b
   ```

3. Reload ClipForge and choose **Ollama** in the menu.

The default model needs roughly 10 GB of video memory. With less, pull a smaller
one such as `qwen2.5:7b` and set `OLLAMA_MODEL=qwen2.5:7b` in `.env`.

### Claude API

1. Create a key in the [Claude Console](https://console.anthropic.com/settings/keys).
   It is billed separately from a Claude subscription.
2. Copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY`.
3. Restart ClipForge and choose **Claude API** in the menu.

The chat panel uses whichever of these two is available.

## Speech-to-text (optional)

ClipForge uses a video's own English captions when it has them. For videos
without any, add [whisper.cpp](https://github.com/ggml-org/whisper.cpp):

1. **Get the program.**
   - **Windows:** download `whisper-blas-bin-x64.zip` from the
     [releases page](https://github.com/ggml-org/whisper.cpp/releases) and extract
     it so that `tools/whisper/Release/whisper-cli.exe` exists.
   - **macOS:** run `brew install whisper-cpp`, then set `WHISPER_BIN` in `.env` to
     the path printed by `which whisper-cli`.
   - **Linux:** download or build `whisper-cli`, then set `WHISPER_BIN` in `.env` to
     its full path.
2. **Get a model.** Save
   [`ggml-small.en.bin`](https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin)
   (488 MB) in `tools/whisper/models/`.
3. Restart ClipForge. The header should say `speech: small.en`.

It runs on the CPU. On a Ryzen 5 7600, a 10-minute video took about 70 seconds.

## YouTube automation (optional)

Once you have clips you like, ClipForge can publish them for you:

1. You **download** a clip and give it a **thumbs up**. Nothing is published without both.
2. The **publisher** uploads it to your channel, as private, public or on a schedule.
3. The **analyst** collects the numbers each day, so you can see what works.
4. With [Claude Code](https://claude.com/claude-code), the included `publish-clips` skill
   writes the titles, and learns your style from your corrections. This part is optional.

**[Follow the setup guide →](docs/YOUTUBE.md)**

## Configuration

No configuration is required. To change something, copy `.env.example` to `.env`,
edit it, and restart.

| Variable | Default | Purpose |
|---|---|---|
| `CLIPFORGE_PROVIDER` | `heuristic` | Default analyzer: `heuristic`, `ollama` or `anthropic` |
| `PORT` | `5177` | Port for the web page |
| `HOST` | `127.0.0.1` | Address to listen on. See the [security note](#privacy-security-and-legal). |
| `OLLAMA_MODEL` | `qwen2.5:14b` | Local model |
| `OLLAMA_HOST` | `http://localhost:11434` | Where Ollama is running |
| `ANTHROPIC_API_KEY` | none | Enables the Claude API |
| `CLIPFORGE_MODEL` | `claude-opus-5` | Claude model |
| `CLIPFORGE_CHAT_PROVIDER` | `auto` | Chat backend: `auto`, `ollama` or `anthropic` |
| `WHISPER_MODEL` | `small.en` | Speech-to-text model |
| `WHISPER_BIN` | in `tools/whisper` | Path to `whisper-cli` |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` | none | For the [YouTube automation](docs/YOUTUBE.md) |

The less common settings are documented in [`.env.example`](.env.example).

## How it works

```mermaid
flowchart LR
    A[Video link] --> B[yt-dlp<br/>video + captions]
    B --> C{Captions?}
    C -- yes --> D[Parse to<br/>timed words]
    C -- no --> W[whisper.cpp] --> D
    D --> E[Analyzer<br/>Ollama / Claude / heuristic]
    E --> F[Validate and<br/>fix clip boundaries]
    F --> G[ffmpeg<br/>crop + captions]
    G --> H[Vertical MP4s]
    H -. ratings and chat .-> E
```

Some of the problems it had to solve:

- **YouTube's automatic captions repeat themselves.** Each line shows up several
  times as it scrolls. The parser keeps only the newly spoken words, along with
  their individual timings.
- **Language models are unreliable with timestamps.** Every suggested clip is
  checked in code: clamped to the video, extended back to the start of the
  sentence, limited in length, and dropped if it overlaps a better one.
- **Local models have small context windows.** Long transcripts are split into
  overlapping sections, analyzed separately, then merged and ranked.
- **Progress has to survive a page refresh.** Updates stream over server-sent
  events, and each new connection starts with a full snapshot of the job.

**Built with** Node.js, Express, Zod, ffmpeg, yt-dlp, whisper.cpp, Ollama and the
Claude API. The front end is plain HTML, CSS and JavaScript with no build step.

## Project layout

```
server/
  index.js              Web server, API routes and live progress stream
  pipeline.js           Runs the steps in order
  jobs.js               Jobs, held in memory
  chat.js               Chat about a finished video
  feedback.js           Ratings, and how they steer later runs
  publish-queue.js      Clips you downloaded and approved
  steps/
    download.js         yt-dlp: details, video and captions
    transcript.js       Captions to timed words
    whisper.js          Speech-to-text
    analyze.js          Prompt, schema and clip validation
    providers/          heuristic.js, ollama.js, anthropic.js
    render.js           Captions, cropping and encoding
  util/                 Program paths, process runner, time formatting
public/                 The web page
publisher/              YouTube sign-in, uploads, scheduling and PLAYBOOK.md
analyst/                YouTube statistics
.claude/skills/         The publish-clips skill for Claude Code
docs/                   YouTube guide and how it was built
test/                   Automated tests
tools/mock-ollama.mjs   Fake Ollama server for working on chat
```

## Development

```bash
npm run dev    # restart automatically when a file changes
npm test       # run the tests, including a real ffmpeg render
```

CI runs the tests on Windows, macOS and Linux with Node 20 and 24.

To work on chat without downloading a model, run `node tools/mock-ollama.mjs` and
start ClipForge with `OLLAMA_HOST=http://localhost:11500`.

Issues and pull requests are welcome.

## Troubleshooting

| Problem | Fix |
|---|---|
| Install says `youtube-dl-exec needs Python` | **Windows:** use `start.bat`, or set `YOUTUBE_DL_SKIP_PYTHON_CHECK=1` before `npm install`. **macOS/Linux:** install Python 3.10 or newer. |
| Downloads used to work and now fail | YouTube changes often. Get the latest yt-dlp with `npm rebuild youtube-dl-exec` (on Windows, set the variable above first). |
| `Port 5177 is already in use` | ClipForge may already be running. Open the page, or set another `PORT` in `.env`. |
| "This video has no English captions" | Set up [speech-to-text](#speech-to-text-optional). |
| "This video is age-restricted" | Use another video. Signing in with cookies is possible (`YTDLP_COOKIES_FILE`), but it often breaks normal videos too. |
| Captions use the wrong font | They use Arial Black. If it is not installed, a fallback is used. Change `Fontname` in `server/steps/render.js`. |
| Clips disappear from the page after a restart | Jobs are kept in memory. The files are still in `output/`. |

## Privacy, security and legal

- **Your data stays on your computer**, apart from downloading the video itself.
  The Claude API option is an exception: it sends the transcript, your
  instructions and your rated examples to Anthropic. The YouTube automation, if you set
  it up, talks to your YouTube channel, and Claude Code reads the clips it publishes.
- **There is no login.** ClipForge only accepts connections from your own computer
  by default. Do not set `HOST` to anything else on a network you do not trust, and
  do not put it on the public internet.
- **Keep `.env` and `data/` private.** They can hold API keys and your YouTube sign-in. Git
  already ignores both.
- **Only use videos you own or have permission to reuse**, and follow the terms of
  the site you download from. You are responsible for what you make and publish.

Screenshot footage: [NASA Goddard](https://www.youtube.com/watch?v=rgVKp8ahU4A).
NASA does not endorse this project. ClipForge is not affiliated with YouTube, Opus
Clip or Anthropic. Built with the help of Claude Code.

## License

[MIT](LICENSE). ffmpeg, yt-dlp and the other components it downloads have their own
licenses.
