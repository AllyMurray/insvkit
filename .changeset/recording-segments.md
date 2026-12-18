---
"insvkit": minor
---

Inspect a complete X5 recording with `inspectRecording(input, { segments: 'all' })` and trim a recording-wide time range with `trimRecording()` or `trim({ input: recording, ... })`. Detect missing segments, gaps and overlaps. Preserve each segment's UTC clock, retain the final frames at file boundaries and verify separate output pairs before making the batch available.
