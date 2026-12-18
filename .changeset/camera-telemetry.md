---
"insvkit": minor
---

Add `readMetadata()` for selected X5 settings and `readTelemetry()` for embedded motion, exposure and opt-in GPS. Time windows use the current clip's local clock, including after repeat trims. Missing or unanchored streams return `null`.
