# How I built it

ClipForge started as one question: could I make my own version of Opus Clip, where I
paste a link and get short clips back? I built it with
[Claude Code](https://claude.com/claude-code), one working step at a time. I described what
I wanted, tested it on real videos, and reported what was wrong.

This page explains the order, the reasons and the mistakes, so you can build something
similar or change this one. If you only want to use it, follow the
[README](../README.md#quick-start) and then the [YouTube guide](YOUTUBE.md).

## Part 1: making the clips

**1. The basic pipeline.** Download, transcript, pick moments, cut, caption. Each step is
its own file in `server/steps/`, so any one can be tested or replaced alone. ffmpeg and
yt-dlp do the heavy lifting.

> *Prompt to try:* "Build a local web app where I paste a YouTube link. It should read the
> captions, pick the best moments, and cut them into vertical 1080×1920 videos with the
> captions burned in. Show me live progress."

**2. Making it free.** The first version needed a paid API. I wanted it to run locally, so
the analyzer became swappable: a scorer with no AI, a local model through Ollama, or the
Claude API. All three return the same data, so nothing else had to change.

> *Prompt to try:* "Make the step that picks clips swappable, so it can use a local model, an
> API, or no AI at all."

**3. Telling it what I want.** First a text box for instructions, then a chat that can
answer questions about the video and re-cut it.

**4. Learning from ratings.** Thumbs up and down, with an optional note. No model is
trained. Past ratings are added to the next prompt, which was much simpler and works right
away.

**5. Videos without captions.** Some videos failed because they had no captions, so I added
local speech-to-text with whisper.cpp.

## Part 2: the YouTube automation

**6. The publisher.** The rule that mattered most came first: a clip goes out only if I
**downloaded it and gave it a thumbs up**. One click can be an accident. Two are a decision.

> *Prompt to try:* "Add a tool that uploads clips to my YouTube channel, but only ones I
> downloaded and upvoted. Check everything before the first upload, and never post the same
> clip twice."

**7. The playbook.** At first I corrected the same mistakes again and again, because a new
session does not remember the last one. So the rules live in a file. Every correction
becomes a written rule, and the skill reads that file before writing anything.

**8. The analyst.** I was guessing which titles worked. The analyst measures it: my own
views each day, and what separates a successful channel's best videos from its worst. It
uses plain arithmetic and no AI, so it costs nothing to run.

**9. Scheduling.** Uploads use YouTube's own scheduling and the analyst runs as a daily
task, so neither depends on me remembering.

## What went wrong, and what I learned

| Problem | What fixed it |
|---|---|
| The transcript had every line two or three times | YouTube's captions repeat as they scroll. Keep only words that carry their own timestamp. |
| Clips started after the setup of a joke | Fix the boundaries in code after the AI answers. Asking for it in the prompt was not enough. |
| "Find funny moments" returned nonsense | The no-AI scorer matches words, and nobody says "funny" when they are being funny. It now says so in the log. |
| Long words ran off the screen | Limit characters per caption line, not only words. |
| Refreshing the page lost everything | Keep the job on the server and send a full snapshot whenever a page connects. |
| Signing in with cookies broke normal videos | Test the ordinary case after fixing the special one. Cookies are now off by default. |
| YouTube silently dropped tags | Read the video back after uploading, and retry if anything is missing. |

If you build something like this with AI:

1. **Get one real result early**, then improve it.
2. **Look at the output yourself.** Several of these bugs came with no error message. The
   video just looked wrong.
3. **Do not trust the AI's output blindly.** Check it in code before you use it.
4. **Write corrections down** in a file it reads every time.
5. **Keep secrets out of the project** from the first day, using `.env` and `.gitignore`.
