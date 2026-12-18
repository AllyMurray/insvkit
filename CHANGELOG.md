# insvkit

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
