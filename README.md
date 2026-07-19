# HN Kiosk

[![Build APK](https://github.com/Evoke4350/hn-kiosk/actions/workflows/build.yml/badge.svg)](https://github.com/Evoke4350/hn-kiosk/actions/workflows/build.yml)

A fast, reactive **Hacker News reader** for Android, built as a fullscreen kiosk with an
on-device behavioral ML pipeline. No Google Play Services, no accounts, no trackers —
runs entirely on-device. Built to run well on cheap hardware (developed on a 2 GB
Amazon Fire HD 8).

<p align="center">
  <img src="docs/feed.png" width="30%" alt="Feed">
  <img src="docs/reader.png" width="30%" alt="Reader mode">
  <img src="docs/discover.png" width="30%" alt="Discover / on-device model">
</p>

## Features

- **Feeds** — Top / New / Best / Ask / Show / Jobs, infinite scroll, live "N new stories" pill.
- **Reader mode** — Mozilla Readability (the Firefox engine) with clean typography; a native
  HTTP bridge fetches article HTML with a desktop UA to bypass CORS.
- **Live preview** — sandboxed iframe of the original page (with a graceful hint when a site
  blocks embedding).
- **Comments** — nested, collapsible, lazily loaded threads.
- **Save & highlight** — bookmark stories, highlight article text (persisted and re-applied on
  reopen), export saves + highlights as Markdown.
- **Search** — full-text via the Algolia HN API.
- **Math** — KaTeX rendering in titles, comments, and articles.
- **On-device summarizer** — extractive (Readability + TextRank-lite), instant and offline. No
  cloud, no LLM.
- **For You** — ranks fresh stories by domain/keyword affinity from your saves.
- **Discover — on-device behavioral ML** — see below.

## The ML pipeline

A genuine, interpretable, fully on-device recommendation pipeline:

```
telemetry ──► feature store (BST) ──► train ──► score live pool ──► ranked "Discover"
(scroll,        dom:* / kw:* nodes,   log-odds   (top/best/new,        (seen + saved
 open, dwell,   recency-decayed       weights    minus seen/saved)      excluded)
 save, hl)      stats
```

- **Feature store** — a binary search tree keyed by `dom:<domain>` and `kw:<token>` features,
  each node holding recency-decayed interaction stats (impressions, opens, dwell, saves,
  highlights). O(log n) upsert + in-order traversal for training.
- **Model** — implicit-feedback **log-odds** weights per feature: positive signals are
  open/dwell/save/highlight; negative is shown-but-skipped. Laplace-smoothed, 7-day half-life.
  Fully interpretable — every recommendation shows **"why"** (the features and weights that
  ranked it).
- **Seen-exclusion** — stories you've already been shown or opened never resurface in Discover.
- **Scheduling** — retrains on launch, on an in-app heartbeat, and via a **framework
  JobScheduler** background job (`BackgroundPipelineJob`) that runs even when the app is closed.
  The job is a standalone Java port of the pipeline (uses a `TreeMap` red-black BST), sharing
  state with the web app through JSON files.

<p align="center"><img src="docs/why.png" width="45%" alt="Per-item explanation"></p>

## Architecture

Thin native shell + a self-contained web app in `app/src/main/assets/`.

| Layer | What |
|---|---|
| `MainActivity.java` | Fullscreen immersive WebView, keep-awake, kiosk lock, async HTTP bridge (CORS bypass), JobScheduler setup, shared-state file bridge |
| `BackgroundPipelineJob.java` | Background retrain (Java pipeline, no WebView) |
| `assets/index.html` + `app.css` | UI |
| `assets/app.js` | Feeds, reader, comments, saves, highlights, search, summarizer, UI |
| `assets/pipeline.js` | Telemetry, BST feature store, training, scoring, scheduling |
| `assets/vendor/Readability.js` | Mozilla Readability (vendored) |

No AndroidX. No third-party Gradle dependencies — just the Android framework + `org.json`.

## Build

Requirements: JDK 17, Android SDK (build-tools 36.1+, platform android-36).

```bash
# point the build at your SDK
echo "sdk.dir=$HOME/Library/Android/sdk" > local.properties   # or set ANDROID_HOME

# build the debug APK
JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew assembleDebug

# install to a connected device (Android 11+ / API 30+)
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Test the background retrain job manually (launch the app once first so it's scheduled):

```bash
adb shell cmd jobscheduler run -f com.defire.toolbox.debug 1001
```

## Privacy

All data — interaction events, the model, saves, highlights — stays on the device
(WebView `localStorage` + app-private files). The only network calls are to the public
Hacker News Firebase API, the Algolia HN search API, article URLs you open, and the KaTeX
CDN (for math fonts). No analytics, no accounts.

## Third-party

- [Mozilla Readability](https://github.com/mozilla/readability) — Apache-2.0 (vendored in `assets/vendor/`)
- [KaTeX](https://katex.org/) — MIT (loaded from CDN)
- [Hacker News API](https://github.com/HackerNews/API) — public
- [Algolia HN Search API](https://hn.algolia.com/api) — public

## License

[MIT](LICENSE).
