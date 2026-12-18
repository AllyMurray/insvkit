---
"insvkit": minor
---

Add `InsvKitError`, stable error codes, discovery diagnostics and free-space details. Missing explicit previews and disk-full writes now report `MISSING_PREVIEW` and `INSUFFICIENT_SPACE` with the original system error in `cause`. Callback failures and cancellation reasons pass through unchanged.
