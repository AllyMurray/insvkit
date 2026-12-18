import { check } from './reader.js'

type FileRole = 'original' | 'preview'
type Step = 'inspecting' | 'planning' | 'finalizing'
type Counted = 'writing' | 'verifying' | 'decoding' | 'seeking'

/** Counts cover the pair within a phase. Elapsed time covers the whole call. */
export type ProgressEvent = { elapsedMs: number } & (
  | { phase: Step; file: null; percent: null }
  | {
      phase: 'writing'
      file: FileRole
      percent: number
      bytesProcessed: number
      bytesTotal: number
      bytesPerSecond: number | null
      estimatedRemainingMs: number | null
    }
  | {
      phase: 'verifying'
      file: FileRole
      /** Null during quick verification, which does not hash packets. */
      percent: number | null
      packetsProcessed: number
      packetsTotal: number
    }
  | {
      phase: 'decoding'
      file: FileRole
      percent: number
      framesProcessed: number
      framesTotal: number
    }
  | {
      phase: 'seeking'
      file: FileRole
      percent: number
      seeksProcessed: number
      seeksTotal: number
    }
)

/** Callbacks run in order. A returned promise is awaited before work continues. */
export type ProgressCallback = (event: ProgressEvent) => void
export type Counter = (file: FileRole, increment: number) => Promise<void> | undefined
export type Progress = ReturnType<typeof createProgress>

/** One clock and one callback per operation, including nested verification. */
export function createProgress(
  callback?: ProgressCallback,
  signal?: AbortSignal,
  now = () => performance.now()
) {
  if (callback === undefined) return
  check(typeof callback === 'function', 'onProgress must be a function', 'INVALID_ARGUMENT')
  const start = now()
  const send = async (event: ProgressEvent) => {
    signal?.throwIfAborted()
    await callback(event)
    signal?.throwIfAborted()
  }
  return {
    step(phase: Step) {
      return send({ phase, elapsedMs: Math.round(now() - start), file: null, percent: null })
    },
    counter(phase: Counted, total: number): Counter {
      const phaseStart = now()
      let processed = 0
      let lastTime = phaseStart
      let lastFile: FileRole | undefined
      return (file, increment) => {
        processed += increment
        const time = now()
        if (lastFile === file && processed < total && time - lastTime < 100) return
        lastTime = time
        lastFile = file
        const elapsedMs = Math.round(time - start)
        const percent = total ? (processed / total) * 100 : 0
        switch (phase) {
          case 'writing': {
            const ms = time - phaseStart
            const rate = processed > 0 && ms >= 100 ? (processed * 1000) / ms : null
            const remaining = rate === null ? null : Math.round(((total - processed) * 1000) / rate)
            return send({
              phase, file, elapsedMs, percent,
              bytesProcessed: processed,
              bytesTotal: total,
              bytesPerSecond: rate === null ? null : Math.round(rate),
              estimatedRemainingMs: processed === total ? 0 : remaining,
            })
          }
          case 'verifying':
            return send({
              phase, file, elapsedMs, percent: total ? percent : null,
              packetsProcessed: processed, packetsTotal: total,
            })
          case 'decoding':
            return send({
              phase, file, elapsedMs, percent, framesProcessed: processed, framesTotal: total,
            })
          case 'seeking':
            return send({
              phase, file, elapsedMs, percent, seeksProcessed: processed, seeksTotal: total,
            })
        }
      }
    },
  }
}
