// Build once, then test what a consumer actually installs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const dir = mkdtempSync(join(tmpdir(), 'insvkit-consumer-'))
const archive = process.argv[2] ? resolve(process.argv[2]) : join(dir, 'package.tgz')
const modules = ['decode', 'errors', 'index', 'inspect', 'metadata', 'movie', 'plan', 'progress', 'reader', 'recordings', 'remux', 'segments', 'telemetry', 'timing', 'trailer', 'verify', 'writer']
const expected = [
  'package/package.json',
  'package/README.md',
  'package/LICENSE',
  ...modules.flatMap(name => ['package/dist/' + name + '.js', 'package/dist/' + name + '.d.ts']),
]

try {
  execFileSync('bun', ['pm', 'pack', '--filename', archive], { stdio: 'inherit' })
  const files = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n')
  assert.deepEqual(files.sort(), expected.sort(), 'Unexpected package contents')
  const consumer = { cwd: dir, stdio: 'inherit' }
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}\n')
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--offline', archive], consumer)
  const installed = JSON.parse(readFileSync(join(dir, 'node_modules/insvkit/package.json')))
  assert.equal(installed.version, pkg.version)
  assert.equal(installed.license, pkg.license)
  const code = Buffer.concat(modules.map(name =>
    readFileSync(join(dir, 'node_modules/insvkit/dist', name + '.js'))))
  const compressed = gzipSync(code).length
  console.log(`Installed JavaScript: ${code.length} bytes, ${compressed} bytes gzipped`)
  assert.ok(code.length <= 100 * 1024, 'JavaScript exceeds 100 KiB')
  assert.ok(compressed <= 28 * 1024, 'Gzipped JavaScript exceeds 28 KiB')
  writeFileSync(join(dir, 'smoke.mjs'), `
    import assert from 'node:assert/strict'
    import * as kit from 'insvkit'
    for (const name of ['discoverRecordings', 'inspectRecording', 'trim', 'inspect', 'inspectPair', 'parseName', 'planTrim', 'readRecord', 'trimPair', 'verifyTrim']) {
      assert.equal(typeof kit[name], 'function', name)
    }
    assert.equal(kit.parseName('VID_20000101_000000_00_001.insv').segment, '001')
    assert.deepEqual(await kit.discoverRecordings('.'), [])
    assert.equal(typeof kit.trimRecording, 'function')
    assert.equal(typeof kit.readMetadata, 'function')
    assert.equal(typeof kit.readTelemetry, 'function')
    assert.throws(() => kit.parseName('bad'), e => e instanceof kit.InsvKitError && e.code === 'INVALID_FILENAME')
  `)
  for (const runtime of ['node', 'bun']) execFileSync(runtime, ['smoke.mjs'], consumer)
  writeFileSync(join(dir, 'consumer.ts'), `
    import { planTrim, trimPair, verifyTrim, type Pair, type TrimAlignment, type TrimRequest } from 'insvkit'
    import type { ProgressCallback, ProgressEvent, VideoTrack } from 'insvkit'
    import { InsvKitError, type InsvKitErrorCode } from 'insvkit'
    declare const failure: unknown
    if (failure instanceof InsvKitError) {
      const code: InsvKitErrorCode = failure.code
      const needed: number | undefined = failure.details.requiredBytes
    }
    import { discoverRecordings, inspectRecording, trim, type AutoTrimRequest, type DiscoveredRecording, type RecordingIssue, type TrimResult } from 'insvkit'
    const entries: DiscoveredRecording[] = await discoverRecordings('./media')
    import { readMetadata, readTelemetry, type CameraMetadata, type Telemetry } from 'insvkit'
    const camera: CameraMetadata = await readMetadata('input.insv')
    const samples: Telemetry = await readTelemetry('input.insv', { streams: ['imu', 'gps'] })
    const speed: number | null | undefined = samples.gps?.[0]?.speedMps
    // @ts-expect-error Unsupported stream name.
    await readTelemetry('input.insv', { streams: ['speed'] })
    import { trimRecording, type Recording, type RecordingTrimResult } from 'insvkit'
    const recording: Recording = await inspectRecording('input.insv', { segments: 'all' })
    const timeline = { input: recording, startMs: 0, endMs: recording.durationMs, outputParent: 'clips' }
    const batch: RecordingTrimResult = await trim(timeline)
    await trimRecording({ ...timeline, input: 'input.insv' })
    await verifyTrim({ source: recording.segments[0].pair, output: batch.segments[0] })
    for (const item of entries) {
      if (item.status === 'paired') {
        const inspected: Pair = await inspectRecording(item.original.path)
        const request = { input: inspected.original.path, outputParent: 'clips', startMs: 0, endMs: 900 } satisfies AutoTrimRequest
        const clip: TrimResult = await trim(request)
        await trim({ input: clip.original, outputParent: 'clips', firstKeyframeMs: 0, lastKeyframeMs: 500 })
        // @ts-expect-error Only trimPair takes an explicit preview.
        await trim({ ...request, preview: item.preview.path })
        // @ts-expect-error Automatic pairing preserves the range union.
        await trim({ ...request, lastKeyframeMs: 500 })
      } else {
        const issue: RecordingIssue = item
        const paths: string[] = issue.originals.concat(issue.previews)
        // @ts-expect-error An issue has no verified pair.
        item.original.path
      }
    }
    declare const pair: Pair
    const fps: number = pair.fps
    const previewRate: number = pair.preview.fps
    const lens: VideoTrack = pair.original.videoTracks[0]
    const rate: number = lens.timescale / lens.frameDuration
    // @ts-expect-error Renamed in 0.5.0.
    pair.original.videos
    declare const alignment: TrimAlignment
    const paths = { original: 'video.insv', preview: 'preview.lrv', outputParent: 'clips' }
    const times = { ...paths, startMs: 100, endMs: 900 } satisfies TrimRequest
    const plan = planTrim(pair, times.startMs, times.endMs, alignment)
    const keys = { ...paths, firstKeyframeMs: plan.fromMs, lastKeyframeMs: plan.toMs }
    await trimPair(keys)
    await trimPair(times)
    const onProgress: ProgressCallback = (event: ProgressEvent) => {
      const percent: number | null = event.percent
      if (event.phase === 'writing') {
        const bytes: number = event.bytesProcessed
        const eta: number | null = event.estimatedRemainingMs
        // @ts-expect-error Only verification events expose packet counts.
        event.packetsTotal
      }
      if (event.phase === 'verifying') event.packetsProcessed
      if (event.phase === 'decoding') event.framesProcessed
      if (event.phase === 'seeking') event.seeksProcessed
    }
    const output = await trimPair({ ...times, alignment, onProgress })
    await verifyTrim({ source: paths, output, onProgress })
    const delta: number = output.requested.startMs - output.firstKeyframeMs
    // @ts-expect-error The two range formats are mutually exclusive even when spread.
    await trimPair({ ...times, ...keys })
    // @ts-expect-error Each range needs two endpoints.
    await trimPair({ ...paths, startMs: 100 })
    // @ts-expect-error An explicit keyframe request cannot be rounded.
    await trimPair({ ...keys, alignment: 'expand' })
    // @ts-expect-error Unknown alignments are invalid.
    await trimPair({ ...times, alignment: 'round' })
  `)
  execFileSync(process.execPath, [
    resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'NodeNext',
    '--typeRoots', resolve('node_modules/@types'), '--types', 'node', 'consumer.ts',
  ], consumer)
  console.log('Checked package contents, imports in Node and Bun, and TypeScript declarations.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
