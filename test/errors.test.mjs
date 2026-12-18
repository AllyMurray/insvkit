import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { copyFile, readdir, writeFile } from 'node:fs/promises'
import { fixture } from './fixture.mjs'
import {
  InsvKitError, discoverRecordings, inspect, inspectRecording, parseName, trim, trimPair, verifyTrim,
} from './subject.mjs'

const coded = code => error => error instanceof InsvKitError && error.code === code

test('typed inspection, discovery and validation failures expose actionable codes', async (t) => {
  const source = await fixture(t)
  const dir = dirname(source.original)
  const input = source.original.replace('002.insv', '003.insv')
  await copyFile(source.original, input)
  assert.throws(() => parseName('not-camera.insv'), coded('INVALID_FILENAME'))
  await assert.rejects(inspectRecording(input), e =>
    coded('MISSING_PREVIEW')(e) && e.details.originals[0] === input)
  const [pair, missing] = await discoverRecordings(dir)
  assert.equal(pair.status, 'paired')
  assert.equal(missing.code, 'MISSING_PREVIEW')
  await assert.rejects(trimPair({ ...source, original: input }), coded('PAIR_MISMATCH'))
  await assert.rejects(trimPair({ ...source, verification: 'typo' }), coded('INVALID_ARGUMENT'))
  await assert.rejects(trimPair({ ...source, firstKeyframeMs: -1 }), coded('INVALID_RANGE'))
  await assert.rejects(trimPair({ ...source, outputParent: dir }), coded('UNSAFE_OUTPUT'))
  const invalid = join(dir, 'VID_20000101_000000_00_004.insv')
  await writeFile(invalid, 'truncated')
  await assert.rejects(inspect(invalid), coded('UNSUPPORTED_FORMAT'))
  assert.deepEqual(await readdir(source.outputParent), [])
})

test('verification distinguishes missing FFmpeg from damaged output', async (t) => {
  const source = await fixture(t)
  const output = await trimPair(source)
  await assert.rejects(verifyTrim({
    source, output, mode: 'full', ffmpegPath: join(source.outputParent, 'missing'),
  }), coded('FFMPEG_NOT_FOUND'))
  await writeFile(output.preview, 'damaged')
  await assert.rejects(verifyTrim({ source, output }), e =>
    coded('VERIFICATION_FAILED')(e) && coded('UNSUPPORTED_FORMAT')(e.cause))
})

test('callbacks and cancellation preserve the caller error even for disk-like errors', async t => {
  const { original: input, outputParent } = await fixture(t)
  const request = { input, outputParent, startMs: 0, endMs: 1001 }
  const reason = Object.assign(new Error('consumer'), { code: 'ENOSPC' })
  await assert.rejects(trim({ ...request, onProgress() { throw reason } }), e => e === reason)
  await assert.rejects(trim({ ...request, signal: AbortSignal.abort(reason) }), e => e === reason)
})
