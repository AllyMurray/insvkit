import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { resolve } from 'node:path'
import { check as validate } from './reader.js'
import { checkVerification as check, InsvKitError } from './errors.js'
import { inspectPair, type Inspection, type Pair } from './inspect.js'
import { planPair, stamps, type FilePlan } from './plan.js'
import { decodeAndSeek } from './decode.js'
import { frameAt, keyTime } from './timing.js'
import { createProgress, type Counter, type Progress, type ProgressCallback } from './progress.js'

export type VerificationLevel = 'none' | 'quick' | 'standard' | 'full'
interface Paths {
  original: string
  preview: string
}

export interface VerifyRequest {
  source: Paths | Pair
  /** A trim result, or paths to a copied pair. Supply the endpoints to check intent. */
  output: Paths & { firstKeyframeMs?: number; lastKeyframeMs?: number; throughEnd?: boolean }
  mode?: VerificationLevel
  ffmpegPath?: string
  signal?: AbortSignal
  /** Receive phase changes and throttled progress across both files. */
  onProgress?: ProgressCallback
}

export interface VerificationReport {
  level: VerificationLevel
  status: 'unverified' | 'passed'
  metadataVerified: boolean
  packetsVerified: number
  videoFramesDecoded: number
  audioSamplesDecoded: number
  seeksVerified: number
  elapsedMs: number
}

export function verificationLevel(value: unknown = 'standard'): VerificationLevel {
  validate(
    value === 'none' || value === 'quick' || value === 'standard' || value === 'full',
    'Invalid verification level. Choose none, quick, standard or full',
    'INVALID_ARGUMENT'
  )
  return value
}

const block = 2 * 1024 * 1024
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

async function readExact(file: FileHandle, offset: number, length: number) {
  const bytes = Buffer.allocUnsafe(length)
  for (let pos = 0; pos < length;) {
    const { bytesRead } = await file.read(bytes, pos, length - pos, offset + pos)
    check(bytesRead, 'Unexpected end of file during verification')
    pos += bytesRead
  }
  return bytes
}

// Packet offsets are in physical file order. Cache adjacent reads but hash each
// packet separately, including packets larger than a single buffer.
function packetHash(file: FileHandle, signal?: AbortSignal) {
  const buffer = Buffer.allocUnsafe(block)
  let base = 0,
    end = 0
  return async (pos: number, length: number) => {
    const hash = createHash('sha256')
    while (length > 0) {
      signal?.throwIfAborted()
      if (pos < base || pos >= end) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, pos)
        check(bytesRead, 'Truncated media packet')
        base = pos
        end = pos + bytesRead
      }
      const n = Math.min(length, end - pos)
      hash.update(buffer.subarray(pos - base, pos - base + n))
      length -= n
      pos += n
    }
    return hash.digest()
  }
}

async function verifyFile(
  plan: FilePlan,
  file: Inspection,
  packets: boolean,
  signal?: AbortSignal,
  verified?: Counter
) {
  const role = file.name.preview ? 'preview' : 'original'
  await verified?.(role, 0)
  const label = file.name.preview ? 'LRV' : 'INSV'
  check(
    file.size === plan.size &&
      !file.clockMismatch &&
      file.videoTracks.every((v) => v.frames === plan.frames),
    label + ' size, clock or frame count mismatch'
  )
  const source = await open(plan.source, flags)
  try {
    const output = await open(file.path, flags)
    try {
      // This writer has a deterministic layout. Require exact sample tables,
      // codec settings, edit lists and clocks before trusting packet boundaries.
      const header = async (offset: number, bytes: Buffer, part: string) => {
        check(
          (await readExact(output, offset, bytes.length)).equals(bytes),
          label + ' ' + part + ' mismatch'
        )
      }
      await header(0, plan.prefix, 'header')
      await header(plan.movieSize - plan.moov.length, plan.moov, 'track tables')
      await header(plan.movieSize + plan.copied, plan.suffix, 'edit metadata')
      for (let p = 0; p < plan.copied; p += block) {
        signal?.throwIfAborted()
        const n = Math.min(block, plan.copied - p)
        await header(
          plan.movieSize + p,
          await readExact(source, plan.base + p, n),
          'camera metadata'
        )
      }
      if (!packets) return 0
      const from = packetHash(source, signal),
        to = packetHash(output, signal)
      let pos = plan.prefix.length
      for (const [i, sample] of plan.samples.entries()) {
        check(sample.output === pos, label + ' packet offset mismatch')
        const expected = await from(sample.offset, sample.length)
        const actual = await to(pos, sample.length)
        check(actual.equals(expected), label + ' SHA-256 mismatch at packet ' + (i + 1))
        pos += sample.length
        if (verified) await verified(role, 1)
      }
      check(pos === plan.movieSize - plan.moov.length, label + ' incomplete media coverage')
      return plan.samples.length
    } finally {
      await output.close()
    }
  } finally {
    await source.close()
  }
}

/** Reopen the files and validate a trim made by this writer. Reject on any failure. */
export async function verifyTrim(request: VerifyRequest): Promise<VerificationReport> {
  return verifyOutput(request, createProgress(request.onProgress, request.signal), true)
}

/** A trim has already reported the input inspection and planning steps. */
export async function verifyOutput(
  request: VerifyRequest,
  progress: Progress,
  standalone = false
): Promise<VerificationReport> {
  const start = performance.now()
  const { source, output, signal, ffmpegPath } = request
  const level = verificationLevel(request.mode)
  const report: VerificationReport = {
    level,
    status: 'unverified',
    metadataVerified: false,
    packetsVerified: 0,
    videoFramesDecoded: 0,
    audioSamplesDecoded: 0,
    seeksVerified: 0,
    elapsedMs: 0,
  }
  signal?.throwIfAborted()
  if (level === 'none') return report

  const src = resolve(typeof source.original === 'string' ? source.original : source.original.path)
  const lrv = resolve(typeof source.preview === 'string' ? source.preview : source.preview.path)
  const original = resolve(output.original),
    preview = resolve(output.preview)
  const paths = [src, lrv, original, preview]
  if (standalone) await progress?.step('inspecting')
  const before = await stamps(...paths)
  const pair = await inspectPair(original, preview).catch((cause) => {
    if (cause instanceof InsvKitError)
      throw new InsvKitError('VERIFICATION_FAILED', cause.message, {}, { cause })
    throw cause
  })
  const parent = await inspectPair(src, lrv)
  if (standalone) await progress?.step('planning')
  const range = pair.original.range
  check(range, 'Missing trim range')
  // Maps use original camera time. The public API uses the current input's
  // keyframes, rounded to the same microsecond precision as inspectPair.
  const video = parent.original.videoTracks[0]
  const origin = frameAt(video, parent.original.range?.startMs ?? 0)
  const from = keyTime(video, frameAt(video, range.startMs) - origin)
  const to = keyTime(video, frameAt(video, range.endMs) - origin)
  check(
    (output.firstKeyframeMs === undefined || from === output.firstKeyframeMs) &&
      (output.lastKeyframeMs === undefined || to === output.lastKeyframeMs),
    'Missing or unexpected trim range'
  )
  const throughEnd = output.throughEnd === true
  check(!throughEnd || output.lastKeyframeMs === undefined, 'Conflicting end boundaries')
  const { main, proxy, startUtcMs } = await planPair(
    parent, from, throughEnd ? parent.durationMs : to, throughEnd
  )
  check(pair.startUtcMs === startUtcMs, 'Unexpected trim UTC start')
  const hash = level !== 'quick'
  const verified = progress?.counter('verifying', hash ? main.samples.length + proxy.samples.length : 0)
  report.packetsVerified += await verifyFile(main, pair.original, hash, signal, verified)
  report.packetsVerified += await verifyFile(proxy, pair.preview, hash, signal, verified)
  report.metadataVerified = true

  if (level === 'full') {
    const stats = await decodeAndSeek(pair, ffmpegPath, signal, progress)
    report.videoFramesDecoded = stats.videoFrames
    report.audioSamplesDecoded = stats.audioSamples
    report.seeksVerified = stats.seeks
  }
  check((await stamps(...paths)) === before, 'A file changed during verification')
  signal?.throwIfAborted()
  report.status = 'passed'
  report.elapsedMs = Math.round(performance.now() - start)
  return report
}
