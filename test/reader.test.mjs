import { tmpdir } from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { inspect, inspectPair, parseName, planTrim, readRecord, timeMap } from './subject.mjs'

const video = 'VID_20000101_000000_00_002.insv'
const proxy = 'LRV_20000101_000000_01_002.lrv'
test('file roles and segment IDs stay distinct', async () => {
  assert.equal(parseName(video).segment, '002')
  assert.equal(parseName(proxy).preview, true)
  assert.equal(parseName(video.replace('.insv', '-trim.insv')).suffix, '-trim')
  assert.throws(() => parseName(proxy.replace('_01_', '_00_')))
  assert.throws(() => parseName(video.replace('_00_', '_10_')))
  await assert.rejects(inspectPair(video, proxy.replace('002.', '001.')), /names/)
  await assert.rejects(inspectPair(video, 'other/' + proxy), /names/)
  await assert.rejects(inspectPair(video, proxy.replace('.lrv', '.cut.lrv')), /names/)
})
test('plans round out to shared frames and retain unknown UTC', () => {
  const pair = { durationMs: 6400, sharedKeysMs: [0, 2002, 4004, 6006], startUtcMs: null }
  assert.deepEqual(planTrim(pair, 2100, 6200), {
    requested: { startMs: 2100, endMs: 6200 },
    fromMs: 2002,
    toMs: 6400,
    utcStartMs: null,
  })
  assert.equal(planTrim({ ...pair, startUtcMs: 1000 }, 2002, 4004).utcStartMs, 3002)
  assert.equal(planTrim(pair, 1000, 4004).toMs, 4004)
  for (const [a, b] of [
    [-1, 5],
    [1, 1],
    [6, 1],
    [1, 6401],
    [NaN, 1],
    [0, Infinity],
  ])
    assert.throws(() => planTrim(pair, a, b), /outside/)
})
test('linear maps require every intermediate frame to agree', async () => {
  const bytes = Buffer.alloc(104)
  ;[32, 1, 48, 3].forEach((v, i) => bytes.writeUInt32LE(v, i * 4))
  ;[80, 200, 280, 0, 200, 40, 240, 80, 280].forEach((v, i) => bytes.writeDoubleLE(v, 32 + i * 8))
  const read = () => timeMap(async () => bytes, { offset: 0, length: bytes.length }, 3, 40)
  assert.deepEqual(await read(), { startMs: 200, endMs: 280 })
  bytes.writeDoubleLE(230, 80)
  await assert.rejects(read(), /non-linear/)
  bytes.writeUInt32LE(2, 4)
  await assert.rejects(read(), /Invalid Studio/)
})
test('invalid directories, oversized records, short files and linked files fail safely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, video)
  await writeFile(path, 'short')
  await assert.rejects(inspect(path), /footer/)
  const bytes = Buffer.alloc(104)
  bytes[8] = 42
  bytes[11] = bytes[16] = 1
  bytes.writeUInt32LE(2, 12)
  bytes.writeUInt32LE(2, 18)
  bytes.writeUInt32LE(10, 28)
  bytes.writeUInt32LE(96, 64)
  bytes.writeUInt32LE(3, 68)
  bytes.write('8db42d694ccc418790edff439fe026bf', 72)
  await writeFile(path, bytes)
  assert.deepEqual(await readRecord(path, 1), Buffer.from([42, 0]))
  assert.equal(await readRecord(path, 128), null)
  bytes.writeUInt32LE(0xffffffff, 18)
  await writeFile(path, bytes)
  await assert.rejects(readRecord(path, 1), /record/)
  bytes.writeUInt32LE(0xffffffff, 28)
  await writeFile(path, bytes)
  await assert.rejects(inspect(path), /bounds/)
  if (process.platform !== 'win32') {
    await symlink(video, join(dir, proxy))
    await assert.rejects(inspect(join(dir, proxy)), { code: 'ELOOP' })
  }
})
