# YouTube automation

Set up ClipForge to upload clips to **your own** channel, publish them on a schedule,
and track how they perform.

> **Do this second.** Get ClipForge [making clips](../README.md#quick-start) first. The
> automation publishes clips that are already there.

## What you get

| Part | What it does |
|---|---|
| **Publisher** | Uploads approved clips, sets titles, descriptions and tags, and schedules them |
| **Analyst** | Collects your views every day, and shows what is working in your niche |
| **`publish-clips` skill** | Lets [Claude Code](https://claude.com/claude-code) write the copy and run the publisher for you (optional) |

```mermaid
flowchart LR
    A[ClipForge<br/>makes clips] --> B{You: download<br/>+ thumbs up}
    B --> C[Queue]
    C --> D[Titles and tags<br/>Claude Code or you]
    P[PLAYBOOK.md<br/>your rules] --> D
    D --> E[Publisher]
    E --> F[YouTube]
    F --> G[Analyst<br/>daily numbers]
    G --> D
    F -. your corrections .-> P
```

A clip is only ever published after you have **downloaded it and given it a thumbs up**.
Everything runs on your computer and signs in as you.

## Part 1: connect your channel

This takes about 15 minutes, once. It is free.

### 1. Have a channel

Sign in at [youtube.com](https://www.youtube.com), click your picture and choose
**Create a channel**. Verify your phone at
[youtube.com/verify](https://www.youtube.com/verify) as well, since unverified channels
have tighter limits.

### 2. Create a Google Cloud project

1. Open [console.cloud.google.com](https://console.cloud.google.com/) and create a new
   project. Make sure it is selected.
2. Under **APIs & Services → Library**, enable both:
   - **YouTube Data API v3**
   - **YouTube Analytics API**

### 3. Set up the sign-in screen

Open **APIs & Services → OAuth consent screen**. Google moves these pages around, so the
names may differ slightly.

1. Choose any app name, such as `ClipForge Publisher`, and use your own email.
2. Set the user type (audience) to **External**.
3. Add your own Google account as a **test user**.
4. If you can, press **Publish app** to move it to "In production". While it is in
   "Testing", Google signs you out every 7 days and you repeat step 6. The button is not
   available on every account. Everything still works without it.

### 4. Create the credentials

Under **Credentials** (or **Clients**), create an **OAuth client ID** with the type
**Desktop app**. Google shows you a client ID and a client secret.

### 5. Add them to ClipForge

Copy `.env.example` to `.env` if you have not already, then fill in:

```ini
YOUTUBE_CLIENT_ID=your-client-id
YOUTUBE_CLIENT_SECRET=your-client-secret
YOUTUBE_ACCOUNT=you@example.com
```

Never share this file or put it on GitHub. Git already ignores it.

### 6. Sign in

```bash
npm run publisher:login
```

Your browser opens. Google warns that it has not verified the app, which is expected
because it is your own. Choose **Advanced → Go to (your app name)**, then **Allow**.

Check that it connected to the right channel:

```bash
npm run publisher -- whoami
```

The sign-in is saved in `data/publisher/token.json`. Treat that file like a password. You
can cancel its access at
[myaccount.google.com/permissions](https://myaccount.google.com/permissions).

## Part 2: publish your clips

### 1. Approve some clips

In ClipForge, press **Download MP4** and then **▲** on each clip you want to publish. See
what is ready:

```bash
npm run publisher -- queue
```

### 2. Set your style

Open [`publisher/PLAYBOOK.md`](../publisher/PLAYBOOK.md) and fill in the section about your
channel.

### 3a. Let Claude Code do it

This needs [Claude Code](https://claude.com/claude-code), which is a paid product. Open it
in the ClipForge folder and the skill loads by itself. Then ask in plain words:

```
/publish-clips
```

```
/publish-clips publish the first one now, the second in 10 minutes, the third in 30
```

It reads your rules and numbers, writes the titles, checks them, uploads, and reports
back. Uploads are private until you ask for otherwise, or change **Publish straight
away?** in the playbook.

**Correct it when it gets something wrong.** Say "that title is too long", and it fixes
the video and writes the rule into your playbook so it does not happen again. This is the
part that makes it improve.

### 3b. Or do it yourself, for free

Write a file such as `batch.json`, using the keys from `queue`:

```json
[
  {
    "key": "ab12cd34/01-example.mp4",
    "title": "Why Hubble's deep field changed everything",
    "description": "A NASA scientist on the photo that surprised everyone.\n\n#shorts #space",
    "tags": ["Hubble", "Hubble deep field explained", "NASA scientist interview"],
    "categoryId": "28"
  }
]
```

| Command | Result |
|---|---|
| `node publisher/cli.js upload-all --meta batch.json --dry-run` | Checks the file. Uploads nothing. |
| `node publisher/cli.js upload-all --meta batch.json` | Uploads as **private** |
| `node publisher/cli.js upload-all --meta batch.json --public` | Uploads and publishes now |
| `node publisher/cli.js upload-all --meta batch.json --at 0,10,30` | First now, the others in 10 and 30 minutes |
| `node publisher/cli.js upload-all --meta batch.json --every 4` | First now, then one every 4 hours |
| `node publisher/cli.js public <videoId>` | Publishes a private video |
| `node publisher/cli.js update <videoId> --meta fix.json` | Changes a title, description or tags |
| `node publisher/cli.js log` | Everything uploaded so far |

YouTube handles the schedule, so your computer can be off by then. Running the same batch
again is safe, because clips that are already uploaded are skipped.

## Part 3: track the numbers

| Command | Shows |
|---|---|
| `npm run analyst` | Your views, and this week's top videos about your subjects. Saved to `data/analyst/BRIEF.md`. |
| `node analyst/study.js @SomeChannel` | What separates a channel's best Shorts from its worst |
| `node analyst/analytics.js` | Impressions, click rate, watch time and traffic sources |
| `node analyst/diagnose.js` | Whether anything is wrong, such as rejected or blocked videos |
| `node analyst/cadence.js @SomeChannel` | How often they post, and whether posting in bursts hurts you |

None of these use AI, and none of them change your channel.

### Run it every day

**Windows:** open **Task Scheduler → Create Basic Task**, choose **Daily**, then **Start a
program**, and pick `analyst\daily.cmd` in your ClipForge folder.

**macOS and Linux:** run `crontab -e` and add this line with your own path:

```
30 8 * * * cd /path/to/clipforge && node analyst/collect.js >> data/analyst.log 2>&1
```

If cron cannot find `node`, use the full path printed by `which node`.

## Troubleshooting

| Problem | Fix |
|---|---|
| `invalid_grant`, or the token expired | Run `npm run publisher:login` again. This is weekly while the Google app is in "Testing". |
| "Access blocked" when signing in | Add your account as a test user (Part 1, step 3). |
| The video uploads but will not go public | YouTube can lock uploads from unverified apps to private. Publish it by hand in YouTube Studio, then run `node publisher/cli.js public <videoId> --studio` to update the log. |
| Tags are missing | YouTube sometimes drops them. The publisher retries, then prints a command to run if it still fails. |
| Upload limit reached | YouTube limits uploads per day, and new channels get fewer. Wait a day and run the same batch again. |
| `analytics.js` says the API is disabled | Enable **YouTube Analytics API** (Part 1, step 2). |

## Before you publish

- Publish only videos you own or have permission to use. Copyright claims and strikes go
  to **your** channel.
- YouTube limits reused and mass-produced content, and may not pay for it. Clips from your
  own videos are the safest use of this.
- You are responsible for what you upload. Read the titles, especially any an AI wrote.
