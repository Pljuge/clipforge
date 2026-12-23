# Publishing playbook

The rules for this channel's titles, descriptions and tags. The `publish-clips`
skill reads this file before writing anything, and adds to it whenever you correct
it. **This is where your automation learns your taste, so edit it freely.**

## The channel

Fill this in first. Everything below works better once it is filled in.

- **Channel name:** _(not set)_
- **What it posts:** _(for example: short clips from my own podcast)_
- **Who watches:** _(existing fans, or people who have never heard of it?)_
- **Default category:** `24` (Entertainment). Others: `23` Comedy, `22` People &
  Blogs, `27` Education, `28` Science & Technology.
- **Publish straight away?** No. Upload as private and let me review.
  _(Change this to "Yes" to let approved clips go public without a review.)_

## Titles

- Up to 100 characters. The first 40 or so matter most, because phones cut off the
  rest.
- Name the person, show or topic early. It is what people search for.
- Say what happens in the clip. Write a hook, not a summary.
- Promise only what the clip delivers.
- Do not reuse ClipForge's own title. It is raw transcript.

These are starting points, not proven rules. Run `node analyst/study.js @SomeChannel`
on a channel you admire and replace them with what actually works in your niche.

## Descriptions

```
<One real sentence saying what the moment is.>

From: <source video title>
<source video link>

#shorts #<show> #<topic>
```

Always credit and link the source video.

## Tags

- Four to eight phrases somebody would actually type, under 500 characters in total.
- **Make the first tag the clip's main subject** (a person, show or topic). The
  analyst uses it to decide what to research.
- Only tags that describe the clip.

## Hard rules

1. Only publish a clip that was both downloaded and given a thumbs up.
2. Never upload the same clip twice.
3. Report every upload, skip and failure, with its link or reason.
4. If a clip mocks or criticises a real person, say so when reporting it.

## Corrections

Newest at the bottom. Each one becomes a rule for every future clip.

```
### YYYY-MM-DD: short name
**It did:** ...
**I said:** ...
**Rule:** ...
```
