// This helper runs in its own process so filesystem overrides cannot leak into
// another test. The writer still creates and writes real temporary files.
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'

if (process.argv[2] === '--simulate-write-fault') {
  await simulate(process.argv[3], JSON.parse(process.argv[4]))
}

async function simulate(fault, request) {
  const controller = new AbortController()
  const realOpen = fs.open
  const overrides = {}
  if (fault === 'no-space') {
    overrides.statfs = async () => ({ bavail: 0, bsize: 4096 })
  } else {
    overrides.open = async (path, flags, ...rest) => {
      const file = await realOpen(path, flags, ...rest)
      // Let the first file finish and the preview header reach disk.
      if (flags === 'wx' && path.endsWith('.lrv')) {
        const write = file.write.bind(file)
        file.write = async (...args) => {
          const written = await write(...args)
          if (fault === 'abort') controller.abort()
          if (fault === 'interrupt') process.kill(process.pid, 'SIGKILL')
          if (fault === 'disk-full') {
            throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' })
          }
          return written
        }
      }
      return file
    }
  }

  if (process.versions.bun) {
    const { mock } = await import('bun:test')
    const replacement = { ...fs, ...overrides }
    mock.module('node:fs/promises', () => replacement)
  } else {
    Object.assign(fs, overrides)
    syncBuiltinESMExports()
  }

  const { trimPair, InsvKitError } = await import('./subject.mjs')
  const expected = {
    'no-space': error => error instanceof InsvKitError && error.code === 'INSUFFICIENT_SPACE'
      && error.details.availableBytes === 0 && error.details.requiredBytes > 8 * 1024 * 1024,
    'disk-full': error => error instanceof InsvKitError && error.code === 'INSUFFICIENT_SPACE'
      && error.cause.code === 'ENOSPC',
    abort: { name: 'AbortError' },
  }
  const job = trimPair({ ...request, signal: controller.signal })
  if (fault === 'interrupt') {
    await job
    assert.fail('Child completed before interruption')
  }
  await assert.rejects(job, expected[fault])
}
