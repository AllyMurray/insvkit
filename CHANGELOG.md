# insvkit

## 0.9.2

### Patch Changes

- 9756fce: Shorten the npm README to a runnable first trim, compatibility and privacy guidance, and links to the full documentation. The library code and TypeScript declarations are unchanged.

## 0.9.1

### Patch Changes

- 94674d4: Link the package homepage and README to the [InsvKit documentation](https://allymurray.github.io/insvkit/), including the quick start, interactive keyframe example and API reference. Add CI checks for the library, documentation examples and published package.

## 0.9.0

### Minor Changes

- 6469c21: Add `readMetadata()` for selected X5 settings and `readTelemetry()` for embedded motion, exposure and opt-in GPS. Time windows use the current clip's local clock, including after repeat trims. Missing or unanchored streams return `null`.

- Read long X5 telemetry records in batches and handle rounding at the final video frame. The raw metadata read limit stays unchanged.

## 0.8.0

### Minor Changes

- 58d462b: Inspect a complete X5 recording with `inspectRecording(input, { segments: 'all' })` and trim a recording-wide time range with `trimRecording()` or `trim({ input: recording, ... })`. Detect missing segments, gaps and overlaps. Preserve each segment's UTC clock, retain the final frames at file boundaries and verify separate output pairs before making the batch available.

## 0.7.0

### Minor Changes

- 1e47d01: Add `InsvKitError`, stable error codes, discovery diagnostics and free-space details. Missing explicit previews and disk-full writes now report `MISSING_PREVIEW` and `INSUFFICIENT_SPACE` with the original system error in `cause`. Callback failures and cancellation reasons pass through unchanged.

## 0.6.0

### Minor Changes

- 240bfe3: Add `discoverRecordings(directory)` to inspect X5 segments in one directory and report missing previews, orphan previews, duplicates and invalid files alongside valid pairs.
  
  Use `inspectRecording(input)` or `trim({ input, outputParent, startMs, endMs })` with an INSV path to locate the matching LRV automatically. Ambiguous or invalid matches fail before any output is written. The existing explicit pair APIs remain available.

## 0.5.0

### Minor Changes

- 01bdbef: **Breaking change** — replace `recording.videos` with `recording.videoTracks` on inspection results, including `pair.original` and `pair.preview`. Read `recording.fps` or `pair.fps` for the original recording rate. Each `VideoTrack` exposes `fps`, `timescale` and `frameDuration`.
  
  Trims and repeat trims now use each file's recorded constant frame rate for video, audio packet selection and edit metadata. Originals and previews can have equal or different rates. Both trim endpoints must still be shared keyframes.

## 0.4.0

### Minor Changes

- baf286f: Track trimming and verification with an optional typed `onProgress` callback on `trimPair()` and `verifyTrim()`. Follow bytes written, packets checked, frames decoded and keyframe seeks across both files. Writing events include throughput and estimated remaining time when available.

## 0.3.0

### Minor Changes

- 181c0bb: Pass `startMs` and `endMs` directly to `trimPair()` or keep using explicit keyframes. Preview the same inclusive video boundaries with `planTrim()`. Time requests default to expanding outwards and also support `contract`, `nearest` and `exact` alignment.
  
  **Breaking change for planning.** `planTrim()` now rejects a default request that extends past the last shared keyframe. It previously returned the video duration as an exclusive end that the writer could not use. Choose an earlier end or explicitly allow a shorter cut. `TrimRequest` is now a union, so use a type intersection to extend it.

## 0.2.0

### Minor Changes

- 7270668: Trim supported X5 INSV and LRV clips again using their local keyframes. Preserve the original recording clock, camera metadata and audio packet boundaries across cuts.

## 0.1.1

### Patch Changes

- 9064586: Add a checklist for verifying the final copy, reviewing the cut in Insta360 Studio and checking for private camera metadata before sharing.

## 0.1.0

First public version of InsvKit. Inspect Insta360 X5 recording pairs, plan a trim at shared keyframes, copy compressed packets to new files and verify the result. The API is experimental.
