---
"insvkit": minor
---

Pass `startMs` and `endMs` directly to `trimPair()` or keep using explicit keyframes. Preview the same inclusive video boundaries with `planTrim()`. Time requests default to expanding outwards and also support `contract`, `nearest` and `exact` alignment.

**Breaking change for planning.** `planTrim()` now rejects a default request that extends past the last shared keyframe. It previously returned the video duration as an exclusive end that the writer could not use. Choose an earlier end or explicitly allow a shorter cut. `TrimRequest` is now a union, so use a type intersection to extend it.
