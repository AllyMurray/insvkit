import { mkdtemp, realpath, rename, statfs } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { check } from './reader.js'
import { InsvKitError, writeFailure } from './errors.js'
import { inspectPair, type Pair } from './inspect.js'
import { inspectRecording as inspectSingle, siblings } from './recordings.js'
import { planPair, stamps } from './plan.js'
import { verificationLevel } from './verify.js'
import { trim as trimSingle, writeTrim, type AutoTrimRequest } from './writer.js'

export interface RecordingSegment {
  index: number
  offsetMs: number
  durationMs: number
  startUtcMs: number
  pair: Pair
}

export interface TimelineIssue {
  kind: 'missing-segment' | 'gap' | 'overlap'
  previous: number
  next: number
  deltaMs: number
}

export interface Recording {
  input: string
  startUtcMs: number
  durationMs: number
  segments: RecordingSegment[]
  issues: TimelineIssue[]
  /** Opaque file identity used to detect changes since inspection. */
  revision: string
}

async function timeline(input: string, signal?: AbortSignal): Promise<Recording> {
  signal?.throwIfAborted()
  const files = await siblings(input)
  const segments: RecordingSegment[] = []
  const issues: TimelineIssue[] = []
  const revisions: string[] = []
  let durationMs = 0
  for (const { index, original, preview } of files) {
    signal?.throwIfAborted()
    const before = await stamps(original, preview)
    const pair = await inspectPair(original, preview)
    check(before === await stamps(original, preview), 'Changed camera pair', 'INPUT_CHANGED')
    revisions.push(JSON.stringify([original, preview, before]))
    const startUtcMs = pair.startUtcMs
    check(startUtcMs !== null && !pair.original.range && !pair.preview.range,
      'Expected original camera segments with known UTC')
    const offsetMs = startUtcMs - (segments[0]?.startUtcMs ?? startUtcMs)
    const previous = segments.at(-1)
    if (previous) {
      check(previous.index !== index, 'Duplicate camera sequence number', 'DUPLICATE_RECORDING')
      check(offsetMs > previous.offsetMs, 'Camera timestamps are out of order', 'TIMELINE_DISCONTINUITY')
      const deltaMs = offsetMs - (previous.offsetMs + previous.durationMs)
      const boundary = { previous: previous.index, next: index, deltaMs }
      if (previous.index + 1 !== index) issues.push({ kind: 'missing-segment', ...boundary })
      if (Math.abs(deltaMs) > 0.001) issues.push({ kind: deltaMs > 0 ? 'gap' : 'overlap', ...boundary })
    }
    segments.push({ index, offsetMs, durationMs: pair.durationMs, startUtcMs, pair })
    durationMs = Math.max(durationMs, offsetMs + pair.durationMs)
  }
  signal?.throwIfAborted()
  return { input, startUtcMs: segments[0].startUtcMs, durationMs, segments, issues, revision: revisions.join('|') }
}

interface AllSegments { segments: 'all'; signal?: AbortSignal }
export function inspectRecording(input: string): Promise<Pair>
export function inspectRecording(input: string, options: AllSegments): Promise<Recording>
export async function inspectRecording(input: string, options?: AllSegments) {
  if (!options) return inspectSingle(input)
  check(options.segments === 'all', 'Expected segments to be all', 'INVALID_ARGUMENT')
  return timeline(resolve(input), options.signal)
}

export interface RecordingTrimRequest extends Pick<AutoTrimRequest,
  'outputParent' | 'signal' | 'verification' | 'ffmpegPath' | 'onProgress'> {
  input: string | Recording
  startMs: number
  endMs: number
  /** Preserve UTC offsets and include both sides of known clock discrepancies. */
  allowDiscontinuities?: boolean
}

function ranges(recording: Recording, startMs: number, endMs: number, allow: boolean) {
  check(Number.isFinite(startMs) && Number.isFinite(endMs) &&
    startMs >= 0 && startMs < endMs && endMs <= recording.durationMs,
    'Range outside recording', 'INVALID_RANGE')
  const selected = recording.segments.filter(s =>
    s.offsetMs < endMs && s.offsetMs + s.durationMs > startMs)
  check(selected.length, 'No recorded frames in range', 'TIMELINE_DISCONTINUITY')
  const first = selected[0], last = selected.at(-1)!
  check(first.offsetMs <= startMs && endMs <= last.offsetMs + last.durationMs,
    'Endpoint falls in a timeline gap', 'TIMELINE_DISCONTINUITY')
  for (const issue of recording.issues) {
    if (issue.previous < first.index || issue.next > last.index) continue
    check(issue.kind !== 'missing-segment', 'Missing camera segment', 'MISSING_SEGMENT')
    check(allow, 'Review the gap or overlap before trimming', 'TIMELINE_DISCONTINUITY')
  }
  return selected.map(({ index, offsetMs, durationMs, pair }) => {
    const localStart = Math.max(0, startMs - offsetMs)
    const localEnd = Math.min(durationMs, endMs - offsetMs)
    const from = pair.sharedKeysMs.findLast(t => t <= localStart)
    const endKey = pair.sharedKeysMs.find(t => t >= localEnd)
    check(from !== undefined, 'No shared starting keyframe', 'INVALID_RANGE')
    return { index, offsetMs, pair, from, to: endKey ?? durationMs, throughEnd: endKey === undefined,
      local: { startMs: localStart, endMs: localEnd } }
  })
}

/** Write one pair per intersecting segment. Expose the directory only after all checks. */
export async function trimRecording(request: RecordingTrimRequest) {
  check(!['firstKeyframeMs', 'lastKeyframeMs', 'preview', 'original', 'alignment'].some(k => k in request),
    'Recording trims require a time range with outward alignment', 'INVALID_ARGUMENT')
  const { input, signal, startMs, endMs, ffmpegPath, onProgress } = request
  const verification = verificationLevel(request.verification)
  const path = resolve(typeof input === 'string' ? input : input.input)
  const recording = await timeline(path, signal)
  if (typeof input !== 'string')
    check(input.revision === recording.revision, 'Recording changed since inspection', 'INPUT_CHANGED')
  const cuts = ranges(recording, startMs, endMs, request.allowDiscontinuities === true)
  const parent = await realpath(request.outputParent)
  check(parent !== await realpath(dirname(path)), 'Use a separate local output folder', 'UNSAFE_OUTPUT')
  let requiredBytes = 8 * 1024 * 1024
  for (const cut of cuts) {
    signal?.throwIfAborted()
    const plan = await planPair(cut.pair, cut.from, cut.to, cut.throughEnd)
    requiredBytes += plan.main.size + plan.proxy.size
  }
  const space = await statfs(parent)
  const availableBytes = space.bsize * space.bavail
  if (!(availableBytes >= requiredBytes))
    throw new InsvKitError('INSUFFICIENT_SPACE', 'Insufficient free space', { requiredBytes, availableBytes })
  signal?.throwIfAborted()
  const staging = await mkdtemp(join(parent, '.writing-recording-')).catch(writeFailure)
  const parts = []
  const snapshots = []
  for (const { index, offsetMs, pair, from, to, throughEnd, local } of cuts) {
    const { lastKeyframeMs, ...clip } = await writeTrim({
      startMs: from, endMs: to, alignment: 'exact', outputParent: staging,
      verification, ffmpegPath, signal, onProgress,
    }, pair.original.path, pair.preview.path, throughEnd)
    snapshots.push(await stamps(clip.original, clip.preview))
    parts.push({ ...clip, index, offsetMs, requested: local, throughEnd,
      lastKeyframeMs: throughEnd ? undefined : lastKeyframeMs, endMs: to })
  }
  check((await timeline(path, signal)).revision === recording.revision,
    'Camera segments changed during trim', 'INPUT_CHANGED')
  for (const [i, part] of parts.entries())
    check((await stamps(part.original, part.preview)) === snapshots[i],
      'Staged segment changed before publication', 'VERIFICATION_FAILED')
  const directory = join(await mkdtemp(join(parent, 'x5-')).catch(writeFailure), 'clips')
  signal?.throwIfAborted()
  await rename(staging, directory).catch(writeFailure)
  const move = (p: string) => join(directory, relative(staging, p))
  return {
    directory, requested: { startMs, endMs }, issues: recording.issues,
    segments: parts.map(p => ({ ...p, directory: move(p.directory),
      original: move(p.original), preview: move(p.preview) })),
  }
}

export type RecordingTrimResult = Awaited<ReturnType<typeof trimRecording>>
type TimelineRequest = RecordingTrimRequest & { input: Recording }
export function trim(request: AutoTrimRequest): ReturnType<typeof trimSingle>
export function trim(request: TimelineRequest): Promise<RecordingTrimResult>
export async function trim(request: AutoTrimRequest | TimelineRequest) {
  return typeof request.input === 'string'
    ? trimSingle(request as AutoTrimRequest)
    : trimRecording(request as TimelineRequest)
}
