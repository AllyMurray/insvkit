---
"insvkit": minor
---

Add `discoverRecordings(directory)` to inspect X5 segments in one directory and report missing previews, orphan previews, duplicates and invalid files alongside valid pairs.

Use `inspectRecording(input)` or `trim({ input, outputParent, startMs, endMs })` with an INSV path to locate the matching LRV automatically. Ambiguous or invalid matches fail before any output is written. The existing explicit pair APIs remain available.
