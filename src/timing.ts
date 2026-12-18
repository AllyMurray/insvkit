// MP4 mdhd timescale (ticks per second) and constant stts sample duration (ticks).
export interface VideoClock {
  timescale: number
  frameDuration: number
}

export function frameAt(clock: VideoClock, ms: number) {
  return Math.round((ms * clock.timescale) / (1000 * clock.frameDuration))
}

export function timeAt(clock: VideoClock, frame: number) {
  return (frame * clock.frameDuration * 1000) / clock.timescale
}

// Publish keyframes in milliseconds, rounded once to the nearest microsecond.
export function keyTime(clock: VideoClock, frame: number) {
  const scale = BigInt(clock.timescale)
  const ticks = BigInt(frame) * BigInt(clock.frameDuration)
  return Number((ticks * 1_000_000n + scale / 2n) / scale) / 1000
}

// Two keyframes can round to the same public microsecond but occur at different times.
export function sameInstant(a: VideoClock, i: number, b: VideoClock, j: number) {
  return (
    BigInt(i) * BigInt(a.frameDuration) * BigInt(b.timescale) ===
    BigInt(j) * BigInt(b.frameDuration) * BigInt(a.timescale)
  )
}

// Round only once, on the original segment clock. A parent cut can contain
// a leading partial AAC packet. The end is the exclusive packet index.
export function audioPacket(clock: VideoClock, frame: number, edge: 'start' | 'end') {
  const numerator = BigInt(frame) * BigInt(clock.frameDuration) * 48000n
  const denominator = BigInt(clock.timescale) * 1024n
  return Number((numerator + (edge === 'end' ? denominator - 1n : 0n)) / denominator)
}
