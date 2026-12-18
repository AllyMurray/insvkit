---
"insvkit": minor
---

**Breaking change** — replace `recording.videos` with `recording.videoTracks` on inspection results, including `pair.original` and `pair.preview`. Read `recording.fps` or `pair.fps` for the original recording rate. Each `VideoTrack` exposes `fps`, `timescale` and `frameDuration`.

Trims and repeat trims now use each file's recorded constant frame rate for video, audio packet selection and edit metadata. Originals and previews can have equal or different rates. Both trim endpoints must still be shared keyframes.
