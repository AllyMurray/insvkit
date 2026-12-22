# InsvKit

[Documentation](https://allymurray.github.io/insvkit/) · [Quick start](https://allymurray.github.io/insvkit/getting-started/quick-start/) · [API reference](https://allymurray.github.io/insvkit/api/overview/) · [Examples](https://allymurray.github.io/insvkit/examples/batch/)

InsvKit is a TypeScript library for inspecting and trimming Insta360 X5 recordings. It copies the compressed video and audio packets into a new INSV and matching LRV preview. Both lens tracks stay editable in Insta360 Studio.

The package is ESM for Bun and Node.js 22+. It has no runtime package dependencies. Only full verification requires an FFmpeg executable.

**Experimental.** Work from local copies and keep the originals. The format is reverse engineered and only a limited X5 layout has been tested. Check your results in Studio before relying on them.

## Install

```sh
bun add insvkit
# or
npm install insvkit
```

InsvKit is in initial development. While the version is `0.x`, minor releases may change the API. Use a lockfile and review the [changelog](https://github.com/AllyMurray/insvkit/blob/main/CHANGELOG.md) before upgrading.

## Build from source

Use Node.js 24 and the Bun release in `.bun-version` for development.

```sh
bun install --frozen-lockfile
bun run lint
bun run build
bun run test
bun run test:node
```

Run `bun run test:package` to build, install and test a local tarball. This also checks the installed JavaScript against budgets of 100 KiB raw and 28 KiB gzipped. See [Releasing](https://github.com/AllyMurray/insvkit/blob/main/RELEASING.md) for the publication process. The examples use fictitious filenames.

## Work on the documentation

The Astro Starlight site has its own dependency lockfile. After building the library, run these commands from the repository root.

```sh
(cd docs-site && bun install --frozen-lockfile)
bun run docs:test
bun run docs:build
bun run docs:preview
```

Use `bun run docs:dev` for live editing. Open the printed URL under `/insvkit/`. Edit pages in `docs-site/src/content/docs/` and navigation in `docs-site/astro.config.mjs`. The production build includes the search index. Keep examples self-contained so CI can typecheck them against the compiled library.

## Trim from an INSV path

Pass the original INSV to `trim()`. InsvKit locates its matching LRV in the same directory, checks the pair and writes a new clip to a separate output folder. Create the output folder first.

```ts
import { trim } from 'insvkit'

const clip = await trim({
  input: './input/VID_20000101_000000_00_001.insv',
  outputParent: './output',
  startMs: 10_000,
  endMs: 60_000,
})

console.log(clip.original, clip.preview, clip.verification)
```

`trim()` takes the same timing, alignment, verification, progress and cancellation options as `trimPair()`. Use `input` in place of `original` and `preview`. Both functions return a `TrimResult` and default to standard verification. You can pass a supported `-trim.insv` for a repeat cut.

To inspect the pair without writing a clip, use `await inspectRecording(input)`. It returns the same `Pair` as `inspectPair(original, preview)`. Both automatic operations require a unique match by recording timestamp, segment number and edit suffix. They reject missing, ambiguous or mismatched pairs. They never generate a replacement preview.

## Discover recordings

`discoverRecordings(directory)` reads one directory and returns a `DiscoveredRecording[]` with one entry per segment and edit suffix. A long recording split across several segments produces several entries. Scanning ignores hidden files, unrelated extensions, subdirectories and file symlinks. Paths in the results are absolute.

```ts
import { discoverRecordings } from 'insvkit'

const recordings = await discoverRecordings('./input')
for (const item of recordings) {
  if (item.status === 'paired') {
    console.log(item.original.path, item.preview.path, item.fps, item.durationMs)
  } else {
    console.warn(item.status, item.message, item.originals, item.previews)
  }
}
```

| Status | Meaning |
| --- | --- |
| `paired` | The files passed `inspectPair()`. The writer checks additional layout and space requirements before creating output. |
| `missing-preview` | An INSV has no matching LRV. |
| `orphan-preview` | An LRV has no matching INSV. |
| `duplicate` | Multiple filenames identify the same original or preview. The scanner lists all candidates. |
| `invalid` | An unsupported filename, unreadable file, corrupt container or timing mismatch prevented inspection. |

Each `RecordingIssue` includes the candidate paths and a message. Other segments remain available. A directory read failure rejects the scan. Pass `{ signal }` as the second argument to cancel between pairs. For batch trimming, pass the two paths from a paired result to `trimPair()` to avoid scanning the directory again.

## Trim across camera segments

Use `{ segments: 'all' }` to read a recording from any of its camera originals. The default `inspectRecording(input)` and `trim({ input: path, ... })` still operate on one pair.

```ts
import { inspectRecording, trim } from 'insvkit'

const recording = await inspectRecording('./input/VID_20000101_000000_00_002.insv', {
  segments: 'all',
})
console.log(recording.durationMs, recording.issues)
for (const part of recording.segments) {
  console.log(part.index, part.offsetMs, part.durationMs, part.pair.fps)
}
const result = await trim({
  input: recording,
  startMs: 570_000,
  endMs: 720_000,
  outputParent: './output',
})
for (const clip of result.segments) console.log(clip.original, clip.preview)
```

For a single call, `trimRecording({ input: path, startMs, endMs, outputParent })` performs the same lookup. Supply unedited camera files in one directory with a shared recording timestamp and distinct numeric segment numbers. Keep files from different cameras separate. InsvKit validates every pair, orders the segments by number and computes offsets from each embedded UTC start. It reports missing numbers between files, gaps and overlaps. The files alone cannot reveal missing footage before the first or after the last available segment.

The requested interval includes its start and excludes its end when selecting segments. A request ending exactly at the next segment's start leaves that segment out. Within each selected segment the writer expands outwards to shared keyframes. If there is no later shared keyframe, it keeps every remaining video frame and AAC packet in each file. Such results have `throughEnd: true`, an exclusive local `endMs` and no `lastKeyframeMs`. Pass the full segment result to `verifyTrim`. A clip ending on a non-keyframe may fail the single-pair writer's repeat-trim checks. Test end-of-file clips in Studio before relying on them.

Clock precision can produce small gaps or overlaps. By default, crossing one fails with `TIMELINE_DISCONTINUITY`. Review `recording.issues` before setting `allowDiscontinuities: true`. This preserves the original offsets without filling gaps or removing overlapping footage. Endpoints in gaps and cuts across missing sequence numbers still fail. A changed recording requires fresh inspection.

End-of-file cuts have passed decoding and seeking on an X5 test copy. Importing those cuts into Insta360 Studio remains unverified.

Each output pair has its own local timecode, `requested` range and verification report. The batch appears under one new directory only after all segments pass their checks. Progress restarts per segment. Failed or cancelled jobs can leave a private `.writing-recording-*` directory. No stitching or re-encoding is performed.

## Inspect a recording

In 0.5.0, **`videos` was renamed to `videoTracks`**. Use `recording.fps` for the recording rate. Use `recording.videoTracks` for individual lens details. An X5 original holds two synchronized lens tracks in one file. Its LRV preview has one video track.

```ts
import { inspect } from 'insvkit'

const recording = await inspect('./input/VID_20000101_000000_00_001.insv')
console.log(recording.fps, recording.durationMs, recording.startUtcMs)
for (const track of recording.videoTracks) {
  console.log(track.codec, track.width, track.height, track.fps)
}
```

Each `VideoTrack` gives the encoded dimensions of that track. Its exact rate is `timescale` (ticks per second) divided by `frameDuration` (ticks per frame). For example, `60000 / 1001` gives about 59.94 fps. With `inspectPair()`, `pair.fps` is the original's rate and `pair.preview.fps` is the preview's rate. Use `pair.sharedKeysMs` for valid lossless cut points. Keyframe spacing can vary independently of frame rate.

## Read camera settings and telemetry

```ts
import { readMetadata, readTelemetry } from 'insvkit'

const input = './input/VID_20000101_000000_00_001.insv'
const camera = await readMetadata(input)
console.log(camera.cameraModel, camera.firmwareVersion, camera.colorProfile)
console.log(camera.hasGyro, camera.hasExposure, camera.hasGps)

const samples = await readTelemetry(input, {
  startMs: 0,
  endMs: Math.min(1000, camera.durationMs),
})
console.log(samples.imu?.length, samples.exposure?.length)
```

`readMetadata()` returns selected camera settings and stream availability, excluding the serial number and GPS coordinates. `nominalFps` is the camera setting. `fps`, `width` and `height` describe the encoded video track in this file. `durationMs` here covers the video frames. Missing camera settings are `null`.

`readTelemetry()` defaults to motion and exposure. To request location explicitly, pass `{ streams: ['gps'] }`. GPS is sensitive and can reveal where a recording was made. Only records embedded in the supplied file are read. For a multi-segment recording, read each segment separately and add its `offsetMs` to local sample times.

| Stream | Contents |
| --- | --- |
| `imu` | Camera-axis acceleration in g and angular velocity in radians per second, using the recorded ranges and IMU timing offset. |
| `exposure` | Shutter duration in seconds for each recorded exposure timestamp. |
| `gps` | UTC milliseconds, position in degrees, speed in m/s, heading in degrees and altitude in meters. Repeated fixes are retained. Void fixes have `valid: false` and null measurements. |

Sample `timeMs` is relative to the current input. The optional interval includes `startMs` and excludes `endMs`. Trim offsets are applied before filtering. The default interval spans the video. A stream is `null` when absent, unrequested or missing required timing or scaling information. An empty array means a readable stream had no samples in the interval. Availability flags describe record presence, which alone cannot guarantee usable samples.

This reader supports indexed X5 camera information, motion, exposure and GPS records (IDs 1, 3, 4 and 7). GPS requires the precise first-frame UTC anchor to agree with the segment clock within one second. Motion uses the device clock without drift correction. Malformed records reject the read.

`readTelemetry()` scans each requested stream in batches and supports up to 2,000,000 samples per stream in the source record. A trim can retain the source segment's full record. Use a time window to limit how many samples the result holds in memory. Reading a full 30-minute motion stream can take several hundred MiB. Pass `signal` for cancellation. The raw `readRecord()` API retains its 16 MiB read budget.

The format is reverse engineered. The [X5 format notes](https://github.com/Schabo/orbis-reframe/blob/main/docs/formats/insta360-x5.md) and [telemetry-parser record definitions](https://github.com/AdrianEddy/telemetry-parser/blob/master/src/insta360/record.rs) informed the field layouts. GPS decoding has been tested with synthetic records. Motion and exposure have also been checked on X5 footage.

## Trim by time

Use a camera original and preview from the same directory, or a supported trim pair. Create a separate output directory first. This example keeps the footage from 10 to 60 seconds in the current input.

```ts
import { trimPair } from 'insvkit'

const source = {
  original: './input/VID_20000101_000000_00_001.insv',
  preview: './input/LRV_20000101_000000_01_001.lrv',
}

const clip = await trimPair({
  ...source,
  outputParent: './output',
  startMs: 10_000,
  endMs: 60_000,
})

console.log(clip.requested, clip.firstKeyframeMs, clip.lastKeyframeMs)
console.log(clip.original, clip.preview, clip.verification)
```

All times are milliseconds from the beginning of the current input. InsvKit selects keyframes shared by both lenses and the preview. `clip.requested` records the times you supplied. `firstKeyframeMs` and `lastKeyframeMs` report the actual first and last video frames included.

**Both selected frames are included.** Adjacent intervals sharing an endpoint copy that frame twice. AAC packets overlapping the interval are copied whole. Audio and video start at zero in the new container and their durations can differ slightly.

Each call creates new files under a unique `x5-*/clip` folder. The writer opens inputs read-only, checks free space, flushes the outputs and runs the selected checks before publishing the directory. Pass `signal` to cancel. A rejected or interrupted job can leave a hidden `.writing-*` folder. Only use output paths returned by a successful call.

**Privacy warning.** A trim can retain location data and thumbnails from outside the cut. [Review the pair before sharing it](#before-sharing-a-trim).

## Preview or control the cut

Use `planTrim()` to preview the same video boundaries without writing files. With shared keyframes every 1,001 ms starting at zero, the example above selects 9,009 ms through 60,060 ms.

```ts
import { inspectPair, planTrim } from 'insvkit'

const pair = await inspectPair(source.original, source.preview)
const plan = planTrim(pair, 10_000, 60_000)
console.log(plan.requested, plan.fromMs, plan.toMs, plan.utcStartMs)
```

Pass an optional `alignment` to `trimPair()` or use the fourth argument of `planTrim(pair, startMs, endMs, alignment)`.

| Alignment | Selected keyframes |
| --- | --- |
| `expand` (default) | Start at or before the requested start and end at or after the requested end. Reject if either boundary is unavailable. |
| `contract` | Start at or after the requested start and end at or before the requested end. |
| `nearest` | Choose the closest keyframe for each endpoint. Ties round outwards. |
| `exact` | Require both times to be shared keyframes. |

Every mode requires `0 <= startMs < endMs <= pair.durationMs` and two distinct, increasing shared keyframes after alignment. The default rejects an end past the final shared keyframe, even when more frames follow it. `contract` and `nearest` can omit requested footage. Planning checks the video boundaries only. The writer also checks the file layout and free space.

For a timeline editor, pick two entries from `pair.sharedKeysMs` or use a reviewed plan. Explicit keyframes always use exact alignment. Supply one complete range format per call.

```ts
const reviewed = await trimPair({
  ...source,
  outputParent: './output',
  firstKeyframeMs: plan.fromMs,
  lastKeyframeMs: plan.toMs,
})
```

## Trim an existing clip

Pass the previous INSV and LRV paths to `trimPair`. The original camera files are optional. Both time ranges and explicit keyframes refer to the **current input**. For example, given a clip with at least three shared keyframes, this removes its first keyframe interval.

```ts
const parent = { original: clip.original, preview: clip.preview }
const { sharedKeysMs } = await inspectPair(parent.original, parent.preview)
if (sharedKeysMs.length < 3) throw new Error('Need a longer input clip')

const shorter = await trimPair({
  ...parent,
  outputParent: './output',
  firstKeyframeMs: sharedKeysMs[1],
  lastKeyframeMs: sharedKeysMs[sharedKeysMs.length - 1],
})
```

The returned keyframe times are relative to the input. To verify this cut, call `verifyTrim({ source: parent, output: shorter })`. The output's `startUtcMs` includes all prior cuts. Read `(await inspect(shorter.original)).range` for its position in the original camera segment.

Each cut replaces the previous edit records and retains the camera metadata. AAC packet selection uses the original recording clock to avoid accumulating rounding errors. Verification compares against the supplied input. It cannot detect damage already present in that input without a separate reference.

## Error handling

Catch `InsvKitError` and branch on its stable `code`. Discovery issues also carry a code. Preserve unknown exceptions, including native filesystem read errors, abort reasons and callback failures.

```ts
import { InsvKitError, trim } from 'insvkit'

try {
  await trim({ input, outputParent, startMs: 0, endMs: 5000 })
} catch (error) {
  if (!(error instanceof InsvKitError)) throw error
  if (error.code === 'MISSING_PREVIEW') console.warn('Locate the matching LRV')
  else if (error.code === 'INSUFFICIENT_SPACE') console.warn(error.details)
  else throw error
}
```

| Operation | Codes |
| --- | --- |
| Selection | `INVALID_ARGUMENT`, `INVALID_FILENAME`, `INVALID_RANGE`, `MISSING_SEGMENT`, `TIMELINE_DISCONTINUITY` |
| Discovery and inspection | `MISSING_ORIGINAL`, `MISSING_PREVIEW`, `DUPLICATE_RECORDING`, `PAIR_MISMATCH`, `UNSUPPORTED_FORMAT`, `IO_ERROR` |
| Writing | `INPUT_CHANGED`, `UNSAFE_OUTPUT`, `INSUFFICIENT_SPACE`, `WRITE_FAILED` |
| Verification | `VERIFICATION_FAILED`, `FFMPEG_NOT_FOUND` |

A failed space check includes `details.requiredBytes` (including the safety margin) and `details.availableBytes`. A disk filling up during a write can lack these counts. The original system error is available as `cause` when wrapped. In 0.7.0 a missing explicit preview and a full disk during writing use `MISSING_PREVIEW` and `INSUFFICIENT_SPACE`, respectively. Check `cause` for the previous native codes.

## Verification

| Level | Checks |
| --- | --- |
| `none` | Skip readback. The report has status `unverified`. |
| `quick` | Check the pair, timestamps, dimensions, frame counts, sample tables, copied camera metadata and edit records. |
| `standard` (default) | Add SHA-256 comparisons with each retained source packet on every track. |
| `full` | Also decode both files, check audio and video continuity and compare every keyframe seek with sequential decoding. |

Use `ffmpegPath` to supply a trusted executable for `full`, or make `ffmpeg` available on PATH. If the decoder is unavailable or a check fails, the operation rejects. Verification can be repeated after a copy.

```ts
import { verifyTrim } from 'insvkit'

const report = await verifyTrim({ source, output: clip, mode: 'full' })
console.log(report.status, report.packetsVerified, report.seeksVerified)
```

For a relocated pair, use `output: { ...clip, original: newInsv, preview: newLrv }`. Keeping the expected endpoints checks that you have the intended interval. If you only provide paths, the verifier uses the range stored in the clip. The verifier expects this writer's layout. Other tools and earlier prototypes can encode equivalent footage differently.

## Progress and cancellation

Pass the same optional `onProgress` callback to `trimPair()` or `verifyTrim()`. It receives a typed `ProgressEvent` with the current `phase`, the active `file` (`'original'`, `'preview'` or `null`), `elapsedMs` since the call began and the current phase's `percent`.

```ts
import type { ProgressCallback } from 'insvkit'

const controller = new AbortController()
const onProgress: ProgressCallback = (event) => {
  const percent = event.percent === null ? '' : event.percent.toFixed(1) + '%'
  console.log(event.phase, event.file ?? '', percent)
  if (event.phase === 'writing') {
    console.log(event.bytesProcessed, event.bytesTotal, event.estimatedRemainingMs)
  }
}

const result = await trimPair({
  ...source,
  outputParent: './output',
  startMs: 10_000,
  endMs: 60_000,
  signal: controller.signal,
  onProgress,
})
```

Counts cover both files and reset when the phase changes. Use an indeterminate indicator when `percent` is `null`. A phase can reach 100% while other checks are still pending. Await the returned promise before using a clip.

| Phase | Progress fields |
| --- | --- |
| `inspecting`, `planning` | `percent` and `file` are `null`. |
| `writing` | `bytesProcessed`, `bytesTotal`, average `bytesPerSecond` and `estimatedRemainingMs` for writing. Rate and estimate are `null` until measurable. |
| `verifying` | `packetsProcessed` and `packetsTotal` count packet hash comparisons. Quick checks report zero packets and `percent: null`. |
| `decoding` | `framesProcessed` and `framesTotal` count video frames across all tracks during full verification. |
| `seeking` | `seeksProcessed` and `seeksTotal` count keyframe checks during full verification. |
| `finalizing` | The trim is about to run its last safety checks and publish the directory. `percent` and `file` are `null`. |

Standalone verification skips writing and finalizing. Mode `none` skips verification events entirely. InsvKit reports progress at most once per 100 ms during a phase, with immediate updates at phase and file changes and on reaching a total.

Call `controller.abort()` to cancel. InsvKit awaits callbacks in order, so keep them short. A thrown error or rejected callback rejects the operation. A cancelled or failed trim can leave private temporary files as described above.

## Before sharing a trim

1. **Verify the files you plan to send.** Keep both source files. Run `verifyTrim` on the final copy with `standard` or `full` and the expected endpoints. Check that `report.status` is `'passed'` and `report.level` matches your choice.
2. **Review the cut in Insta360 Studio.** Open the trimmed INSV with its matching LRV in the same directory. Check the first and last frames, seek through the clip and listen for audio sync. Both endpoint frames are included.
3. **Check what you are sharing.** The trimmed pair retains camera metadata from the entire source segment. Locations, telemetry, thumbnails and device information can reveal details outside the cut. If those details are private, keep the pair local and inspect a separate export before sharing it.

## API

| Function | Returns |
| --- | --- |
| `discoverRecordings(directory, options?)` | Inspected pairs and issues for one directory. |
| `inspectRecording(input)` | An inspected pair located from its INSV path. |
| `inspectRecording(input, { segments: 'all' })` | Ordered camera segments, UTC offsets, duration and timeline issues. |
| `trimRecording(request)` | One output pair per intersecting segment, plus timeline issues. |
| `trim(request)` | The same result as `trimPair` with automatic preview lookup. |
| `parseName(path)` | Recording and segment identifiers, suffix and preview role. |
| `inspect(path)` | Track details, clocks, keyframes, mapped range and indexed metadata. |
| `inspectPair(original, preview)` | Timing and naming checks, both inspections, shared keyframes and segment-local video duration. |
| `readRecord(path, id)` | Raw metadata bytes or `null` if absent. The metadata read budget is 16 MiB per call. |
| `readMetadata(path)` | Camera settings, encoded dimensions, video timing and record availability. |
| `readTelemetry(path, options?)` | Clip-local motion and exposure samples, with optional GPS. |
| `planTrim(pair, startMs, endMs, alignment?)` | Requested times, inclusive shared keyframes (`fromMs`, `toMs`) and UTC start when known. |
| `trimPair(request)` | New paths, requested times, selected keyframes, UTC start, byte and sample counts, and verification report. |
| `verifyTrim(request)` | A read-only check against the original pair. Returns a verification report. |

The reader uses the embedded video clock for each segment and applies the mapped source offset when available. If an edit is detected and its offset is unknown, `startUtcMs` is `null`. Matching clocks and filenames cannot prove that two files show the same scene.

## Supported writer layout

- One X5 segment with indexed v3 metadata and matching camera filenames, or a matching `-trim` pair with the supported linear frame map, edit records and track layout.
- Re-trimming has been tested with InsvKit 0.1.1 output and one X5 `Video (Original)` export from Studio 6.1.2. Other editors and layouts may be rejected. Both inputs must have the same timeline.
- Two synchronized constant-rate HEVC lens tracks, a constant-rate AVC preview and 48 kHz AAC audio. The writer reads each file's timing and requires shared keyframes at both endpoints. The preview can run at the same rate or a different rate.
- Real X5 testing covers 59.94 fps originals with 29.97 fps previews. Tests with generated files cover additional integer and fractional rates. Check other camera modes in Studio before relying on them.
- One sample per chunk, with grouped AAC packets also supported on the tested Studio layout. No reordered frames. Output media offsets must fit in 32 bits.

Use trusted local directories. Keep private recordings, camera dumps and logs outside the checkout. The test suite builds small synthetic containers in temporary directories and needs no camera files. The synthetic packets test container handling. Real camera decoding and Studio import need separate checks.

## License

[MIT](https://github.com/AllyMurray/insvkit/blob/main/LICENSE)
