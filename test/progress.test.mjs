import assert from 'node:assert/strict'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from './fixture.mjs'
import { createProgress, trimPair, verifyTrim } from './subject.mjs'

const phases = (events) => [...new Set(events.map((e) => e.phase))]
const snapshot = ({ original, preview }) => Promise.all([readFile(original), readFile(preview)])

function counted(events, phase, unit, total) {
  const group = events.filter((e) => e.phase === phase)
  assert.deepEqual([...new Set(group.map((e) => e.file))], ['original', 'preview'])
  assert.equal(group[0].percent, 0)
  assert.equal(group.at(-1).percent, 100)
  let previous = 0
  for (const event of group) {
    assert.equal(event[unit + 'Total'], total)
    const processed = event[unit + 'Processed']
    assert.ok(processed >= previous && processed <= total)
    assert.equal(event.percent, (processed / total) * 100)
    previous = processed
  }
}

test('the callback observes the pair without changing its bytes or restarting its clock', async (t) => {
  const { original, preview, outputParent } = await fixture(t, 5)
  const source = { original, preview, outputParent, startMs: 100, endMs: 2100 }
  const events = []
  const clip = await trimPair({ ...source, onProgress: (e) => events.push(e) })
  assert.deepEqual(phases(events), ['inspecting', 'planning', 'writing', 'verifying', 'finalizing'])
  assert.equal(events.at(-1).phase, 'finalizing')
  for (const [i, event] of events.entries()) {
    assert.ok(event.elapsedMs >= (events[i - 1]?.elapsedMs ?? 0))
    assert.ok(!JSON.stringify(event).includes(outputParent))
    if (event.file === null) assert.equal(event.percent, null)
  }
  counted(events, 'writing', 'bytes', clip.totalBytes)
  counted(events, 'verifying', 'packets', clip.verification.packetsVerified)
  assert.deepEqual(await snapshot(clip), await snapshot(await trimPair(source)))

  const standalone = []
  const report = await verifyTrim({ source, output: clip, onProgress: (e) => standalone.push(e) })
  assert.deepEqual(phases(standalone), ['inspecting', 'planning', 'verifying'])
  counted(standalone, 'verifying', 'packets', report.packetsVerified)
})

test('none skips verification events and quick never claims packet hashes', async (t) => {
  const source = await fixture(t)
  for (const verification of ['none', 'quick']) {
    const events = []
    const onProgress = (event) => events.push(event)
    const output = await trimPair({ ...source, verification, onProgress })
    assert.equal(phases(events).includes('verifying'), verification === 'quick')
    events.length = 0
    await verifyTrim({ source, output, mode: verification, onProgress })
    if (verification === 'none') assert.deepEqual(events, [])
    else {
      const checks = events.filter((e) => e.phase === 'verifying')
      assert.deepEqual(checks.map((e) => e.file), ['original', 'preview'])
      for (const e of checks) {
        assert.equal(e.percent, null)
        assert.equal(e.packetsProcessed, 0)
        assert.equal(e.packetsTotal, 0)
      }
    }
  }
})

test('100 ms throttling preserves transitions, byte rate, estimates and the final count', async () => {
  const events = []
  let time = 0
  const progress = createProgress((e) => events.push(e), undefined, () => time)
  await progress.step('inspecting')
  time = 500
  const write = progress.counter('writing', 1000)
  await write('original', 0)
  time += 99
  await write('original', 100)
  assert.equal(events.length, 2)
  assert.equal(events[1].bytesPerSecond, null)
  assert.equal(events[1].estimatedRemainingMs, null)
  time++
  await write('original', 150)
  assert.equal(events[2].elapsedMs, 600)
  assert.equal(events[2].bytesPerSecond, 2500)
  assert.equal(events[2].estimatedRemainingMs, 300)
  await write('original', 500)
  await write('preview', 0)
  await write('preview', 250)
  assert.deepEqual(events.map((e) => e.percent), [null, 0, 25, 75, 100])
  assert.equal(events.at(-1).estimatedRemainingMs, 0)
})

test('aborting or rejecting a callback stops work before publication', async (t) => {
  const source = await fixture(t)
  const before = await snapshot(source)
  await assert.rejects(trimPair({ ...source, onProgress: true }), /onProgress/)
  await assert.rejects(verifyTrim({ source, output: source, onProgress: null }), /onProgress/)
  const failure = new Error('observer failed')
  await assert.rejects(trimPair({ ...source, onProgress() { throw failure } }), failure)
  assert.deepEqual(await readdir(source.outputParent), [])
  for (const phase of ['inspecting', 'planning', 'writing', 'verifying', 'finalizing']) {
    const controller = new AbortController()
    let last
    await assert.rejects(trimPair({
      ...source,
      signal: controller.signal,
      onProgress(e) {
        last = e.phase
        if (last === phase) controller.abort()
      },
    }), { name: 'AbortError' })
    assert.equal(last, phase)
  }
  await assert.rejects(trimPair({
    ...source,
    async onProgress(e) {
      await Promise.resolve()
      if (e.phase === 'finalizing') throw failure
    },
  }), failure)
  assert.ok((await readdir(source.outputParent)).every((name) => name.startsWith('.writing-')))
  assert.deepEqual(await snapshot(source), before)
})

// Model the framecrc output for the fixture's one-second trim. Split a row
// across chunks and leave the last row unterminated to exercise streaming.
async function decoder(source, corruptSeek = false) {
  const path = join(source.outputParent, '..', 'fixture-decoder')
  await writeFile(path, `#!/usr/bin/env node
const args = process.argv.slice(2)
const count = args[args.indexOf('-i') + 1].endsWith('.insv') ? 2 : 1
const row = (id, pts, duration) => [id, pts, pts, duration, 4, '0x12345678'].join(', ')
if (args.includes('-ss')) {
  process.stdout.write(row(0, 0, 1).replace('12345678', '${corruptSeek ? 'deadbeef' : '12345678'}'))
} else {
  const lines = ['# header']
  for (let stream = 0; stream < count; stream++)
    for (let i = 0; i < (count === 2 ? 61 : 31); i++) lines.push(row(stream, i, 1))
  lines.push(row(count, 0, 47 * 1024))
  const text = lines.join('\\n')
  process.stdout.write(text.slice(0, 113))
  setTimeout(() => process.stdout.write(text.slice(113)), 120)
}
`, { mode: 0o700 })
  return path
}

test('full verification reports decoded frames and successful seeks', {
  skip: process.platform === 'win32',
}, async (t) => {
  const source = await fixture(t)
  const ffmpegPath = await decoder(source)
  const events = []
  const { verification } = await trimPair({
    ...source, ffmpegPath, verification: 'full', onProgress: (e) => events.push(e),
  })
  assert.equal(verification.status, 'passed')
  assert.equal(verification.videoFramesDecoded, 153)
  assert.equal(verification.seeksVerified, 6)
  assert.deepEqual(phases(events), [
    'inspecting', 'planning', 'writing', 'verifying', 'decoding', 'seeking', 'finalizing',
  ])
  counted(events, 'decoding', 'frames', 153)
  counted(events, 'seeking', 'seeks', 6)
})

test('a mismatched seek never counts as progress or publishes the trim', {
  skip: process.platform === 'win32',
}, async (t) => {
  const source = await fixture(t)
  const ffmpegPath = await decoder(source, true)
  const events = []
  await assert.rejects(trimPair({
    ...source, ffmpegPath, verification: 'full', onProgress: (e) => events.push(e),
  }), /Seek mismatch/)
  assert.equal(events.at(-1).phase, 'seeking')
  assert.equal(events.at(-1).seeksProcessed, 0)
  assert.ok((await readdir(source.outputParent)).every((name) => name.startsWith('.writing-')))
})

test('abort while the decoder is running closes the child and leaves the pair private', {
  skip: process.platform === 'win32',
}, async (t) => {
  const source = await fixture(t)
  const before = await snapshot(source)
  const ffmpegPath = join(source.outputParent, '..', 'slow-decoder')
  await writeFile(ffmpegPath, `#!/usr/bin/env node
setTimeout(() => process.stdout.write('0,0,0,1,4,0x12345678\\n'), 150)
setTimeout(() => process.exit(1), 3000)
`, { mode: 0o700 })
  const controller = new AbortController()
  const events = []
  await assert.rejects(trimPair({
    ...source, ffmpegPath, verification: 'full', signal: controller.signal,
    onProgress(event) {
      events.push(event)
      if (event.phase === 'decoding' && event.framesProcessed === 1) controller.abort()
    },
  }), { name: 'AbortError' })
  assert.equal(events.at(-1).framesProcessed, 1)
  assert.ok((await readdir(source.outputParent)).every((name) => name.startsWith('.writing-')))
  assert.deepEqual(await snapshot(source), before)
})

test('standalone verification propagates a rejected progress callback and can be retried', async (t) => {
  const source = await fixture(t)
  const output = await trimPair(source)
  const before = await snapshot(output)
  const failure = new Error('stop checking')
  await assert.rejects(verifyTrim({
    source, output,
    async onProgress(e) {
      if (e.phase === 'verifying' && e.file === 'preview') throw failure
    },
  }), failure)
  assert.deepEqual(await snapshot(output), before)
  assert.equal((await verifyTrim({ source, output })).status, 'passed')
})
