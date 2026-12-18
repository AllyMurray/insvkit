import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fixture } from './fixture.mjs'
import { readMetadata, readRecord, readTelemetry, trimPair } from './subject.mjs'

const device = 2_000_000
const utc = Date.UTC(2000, 0, 1) + 250
const concat = (...values) => Buffer.concat(values)
function varint(value) {
  const bytes = []
  do {
    bytes.push(value % 128 + (value >= 128 ? 128 : 0))
    value = Math.floor(value / 128)
  } while (value)
  return Buffer.from(bytes)
}
function uint(tag, value) {
  return concat(varint(tag * 8), varint(value))
}
function data(tag, bytes) {
  const b = Buffer.from(bytes)
  return concat(varint(tag * 8 + 2), varint(b.length), b)
}
function double(tag, value) {
  const b = Buffer.alloc(8)
  b.writeDoubleLE(value)
  return concat(varint(tag * 8 + 1), b)
}
const cameraInfo = concat(
  data(1, 'private-device'), data(2, 'Insta360 X5'), data(3, 'test-firmware'),
  uint(20, 60), data(22, 'standard'), uint(24, device), double(25, 10.5),
  double(28, 1.6), uint(29, 1), uint(62, 1), data(65, concat(uint(1, 32), uint(2, 2000))),
  data(98, concat(uint(1, device), uint(3, utc))), data(255, 'ignored'),
)

function imu(time) {
  const b = Buffer.alloc(20)
  b.writeBigUInt64LE(BigInt(device + time * 1000 + 1600))
  const values = [1024, 0, -1024, 16384, 0, -16384]
  values.forEach((n, i) => b.writeUInt16LE(32768 + n, 8 + i * 2))
  return b
}
function exposure(time) {
  const b = Buffer.alloc(16)
  b.writeBigUInt64LE(BigInt(device + time * 1000))
  b.writeDoubleLE(0.005, 8)
  return b
}
function gps(time, status = 'A') {
  const b = Buffer.alloc(53)
  b.writeBigUInt64LE(BigInt(Math.floor((utc + time) / 1000)))
  b.writeUInt16LE((utc + time) % 1000, 8)
  b.write(status, 10)
  b.writeDoubleLE(1.5, 11)
  b.write('S', 19)
  b.writeDoubleLE(2.25, 20)
  b.write('W', 28)
  b.writeDoubleLE(10, 29)
  b.writeDoubleLE(180, 37)
  b.writeDoubleLE(120, 45)
  return b
}

test('camera settings distinguish nominal and encoded rates and omit private fields', async t => {
  const source = await fixture(t, 3, [[3, imu(0)], [7, gps(0)]], { cameraInfo })
  const meta = await readMetadata(source.original)
  assert.equal(meta.cameraModel, 'Insta360 X5')
  assert.equal(meta.firmwareVersion, 'test-firmware')
  assert.equal(meta.colorProfile, 'standard')
  assert.equal(meta.nominalFps, 60)
  assert.equal(meta.fps, 60000 / 1001)
  assert.equal(meta.rollingShutterMs, 10.5)
  assert.equal(meta.hasGps, true)
  assert.equal(meta.hasExposure, false)
  assert.equal(meta.hasGyro, true)
  assert.doesNotMatch(JSON.stringify(meta), /private-device|latitude|longitude/)
  assert.equal((await readMetadata(source.preview)).fps, 30000 / 1001)
})

test('IMU scaling and shutter times use the device clock, filtering before and after the interval', async t => {
  const times = [-100, 0, 100, 500, 2002]
  const source = await fixture(t, 2, [
    [3, Buffer.concat(times.map(imu))], [4, Buffer.concat(times.map(exposure))],
  ], { cameraInfo })
  const samples = await readTelemetry(source.original, { startMs: 100, endMs: 500 })
  assert.equal(samples.imu.length, 1)
  assert.equal(samples.imu[0].timeMs, 100)
  assert.deepEqual(samples.imu[0].accelerationG, { x: 1, y: 0, z: -1 })
  assert.equal(samples.imu[0].angularVelocityRadPerSec.x, 1000 * Math.PI / 180)
  assert.deepEqual(samples.exposure, [{ timeMs: 100, shutterSeconds: 0.005 }])
  const all = await readTelemetry(source.original)
  assert.deepEqual(all.imu.map(x => x.timeMs), [0, 100, 500])
  assert.equal(all.gps, null)
})

test('GPS is opt-in, uses the precise UTC anchor and leaves void fixes unknown', async t => {
  const { original } = await fixture(t, 2, [
    [7, concat(gps(-1), gps(120), gps(120), gps(222, 'V'), gps(1000))],
  ], { cameraInfo })
  assert.equal((await readTelemetry(original)).gps, null)
  const samples = await readTelemetry(original, { streams: ['gps'], endMs: 1000 })
  assert.equal(samples.gps.length, 3)
  assert.deepEqual(samples.gps[0], {
    timeMs: 120, utcMs: utc + 120, valid: true, latitude: -1.5, longitude: -2.25,
    speedMps: 10, headingDegrees: 180, altitudeM: 120,
  })
  assert.equal(samples.gps[2].valid, false)
  assert.equal(samples.gps[2].speedMps, null)
  assert.equal(samples.gps[2].latitude, null)
  assert.equal(samples.imu, null)
})

test('nested trims exclude out-of-clip records and preserve absolute GPS time', async t => {
  const times = [0, 1500, 2002, 2400, 3500, 5500]
  const source = await fixture(t, 6, [
    [3, Buffer.concat(times.map(imu))], [4, Buffer.concat(times.map(exposure))],
    [7, Buffer.concat(times.map(t => gps(t)))],
  ], { cameraInfo })
  const before = await readFile(source.original)
  const first = await trimPair({ ...source, firstKeyframeMs: 1001, lastKeyframeMs: 5005 })
  const child = await trimPair({ original: first.original, preview: first.preview,
    firstKeyframeMs: 1001, lastKeyframeMs: 2002, outputParent: source.outputParent })
  for (const path of [child.original, child.preview]) {
    const streams = ['imu', 'exposure', 'gps']
    const samples = await readTelemetry(path, { streams })
    for (const stream of streams)
      assert.deepEqual(samples[stream].map(s => s.timeMs), [0, 398])
    assert.equal(samples.gps[0].utcMs, utc + 2002)
  }
  assert.deepEqual(await readFile(source.original), before)
})

test('absent records, clocks and calibration do not invent zero measurements', async t => {
  const unknown = await fixture(t, 2, [[3, imu(1)], [7, gps(20)]], { cameraInfo: uint(62, 1) })
  const none = { imu: null, gps: null, exposure: null }
  assert.deepEqual(await readTelemetry(unknown.original, { streams: ['gps', 'imu'] }), none)
  const noRecords = await fixture(t, 2, [], { cameraInfo })
  assert.deepEqual(await readTelemetry(noRecords.original), none)
  const empty = await fixture(t, 2, [[3, imu(-10)]], { cameraInfo })
  assert.deepEqual((await readTelemetry(empty.original)).imu, [])
})

test('malformed fields and sample records fail closed, cancellation is preserved', async t => {
  for (const bytes of [Buffer.from([18, 20]), Buffer.alloc(20, 128), concat(uint(24, 1), uint(24, 2))]) {
    const file = await fixture(t, 2, [], { cameraInfo: bytes })
    await assert.rejects(readMetadata(file.original), { code: 'UNSUPPORTED_FORMAT' })
  }
  const { original } = await fixture(t, 2, [[3, Buffer.alloc(19)], [7, gps(0, '?')]], { cameraInfo })
  await assert.rejects(readTelemetry(original), { code: 'UNSUPPORTED_FORMAT' })
  await assert.rejects(readTelemetry(original, { streams: ['gps'] }), { code: 'UNSUPPORTED_FORMAT' })
  await assert.rejects(readTelemetry(original, { startMs: -1 }), { code: 'INVALID_RANGE' })
  await assert.rejects(readTelemetry(original, { streams: ['unknown'] }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(readTelemetry(original, { signal: AbortSignal.abort() }), /abort/i)
})

test('large IMU records support bounded time ranges without expanding readRecord', async t => {
  const record = Buffer.alloc(20 * (16_384 * 52 + 1))
  imu(100).copy(record, 20 * (16_384 - 1))
  imu(101).copy(record, 20 * 16_384)
  imu(102).copy(record, record.length - 20)
  const { original } = await fixture(t, 2, [[3, record]], { cameraInfo })
  await assert.rejects(readRecord(original, 3), /Metadata read budget exceeded/)
  const result = await readTelemetry(original, { startMs: 100, endMs: 103 })
  assert.deepEqual(result.imu.map(s => s.timeMs), [100, 101, 102])
})

test('rounding at the final frame does not invalidate a telemetry range', async t => {
  const { original } = await fixture(t, 2, [[4, exposure(2001)]], { cameraInfo })
  const { durationMs } = await readMetadata(original)
  const endMs = durationMs + 2 ** -42
  assert.ok(endMs > durationMs)
  assert.equal((await readTelemetry(original, { endMs })).exposure.length, 1)
  await assert.rejects(readTelemetry(original, { endMs: durationMs + 0.001 }), { code: 'INVALID_RANGE' })
})
