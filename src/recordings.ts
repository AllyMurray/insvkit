import { lstat, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { inspectPair, parseName, type Pair } from './inspect.js'
import { check } from './reader.js'

interface Candidates {
  originals: string[]
  previews: string[]
}

export interface RecordingIssue extends Candidates {
  status: 'missing-preview' | 'orphan-preview' | 'duplicate' | 'invalid'
  message: string
}

export type DiscoveredRecording = (Pair & { status: 'paired' }) | RecordingIssue

function key(name: ReturnType<typeof parseName>) {
  return name.recording + '_' + name.segment + name.suffix
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// Keep all candidates until the directory has been read. Never pick the
// first of several spellings of the same camera filename.
export function groupFiles(paths: string[]) {
  const groups = new Map<string, Candidates>()
  const invalid: RecordingIssue[] = []
  for (const path of paths) {
    let name
    try {
      name = parseName(path)
    } catch (error) {
      const preview = /\.lrv$/i.test(path)
      invalid.push({
        status: 'invalid',
        message: message(error),
        originals: preview ? [] : [path],
        previews: preview ? [path] : [],
      })
      continue
    }
    const id = key(name)
    const group: Candidates = groups.get(id) ?? { originals: [], previews: [] }
    if (name.preview) group.previews.push(path)
    else group.originals.push(path)
    groups.set(id, group)
  }
  return { groups, invalid }
}

async function scan(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true })
  const paths = entries
    .filter((e) => e.isFile() && !e.name.startsWith('.') && /\.(insv|lrv)$/i.test(e.name))
    .map((e) => join(directory, e.name))
    .sort()
  return groupFiles(paths)
}

export function pairingIssue(group: Candidates): RecordingIssue | undefined {
  const { originals, previews } = group
  if (originals.length > 1 || previews.length > 1)
    return { ...group, status: 'duplicate', message: 'Multiple files match the same recording role' }
  if (!originals.length)
    return { ...group, status: 'orphan-preview', message: 'Missing INSV original' }
  if (!previews.length)
    return { ...group, status: 'missing-preview', message: 'Missing LRV preview' }
}

/** Resolve only the names. Each caller validates the pair before using it. */
export async function findPreview(original: string) {
  const name = parseName(original)
  check(!name.preview, 'Expected an INSV original')
  check((await lstat(original)).isFile(), 'Expected a regular input file')
  const { groups } = await scan(dirname(original))
  const group = groups.get(key(name))
  check(group, 'Original not found in recording directory')
  const issue = pairingIssue(group)
  if (issue) throw new Error(issue.message)
  return group.previews[0]
}

/** Locate and inspect the matching sibling LRV for a single INSV segment. */
export async function inspectRecording(input: string): Promise<Pair> {
  const original = resolve(input)
  return inspectPair(original, await findPreview(original))
}

/** Inspect one directory without recursing or following file symlinks. */
export async function discoverRecordings(
  directory: string,
  options: { signal?: AbortSignal } = {}
): Promise<DiscoveredRecording[]> {
  const { signal } = options
  signal?.throwIfAborted()
  const { groups, invalid } = await scan(resolve(directory))
  const results: DiscoveredRecording[] = []
  // Inspect one pair at a time to bound open file handles on large cards.
  for (const id of [...groups.keys()].sort()) {
    signal?.throwIfAborted()
    const group = groups.get(id)!
    const issue = pairingIssue(group)
    if (issue) {
      results.push(issue)
      continue
    }
    try {
      const pair = await inspectPair(group.originals[0], group.previews[0])
      results.push({ status: 'paired', ...pair })
    } catch (error) {
      results.push({ ...group, status: 'invalid', message: message(error) })
    }
  }
  signal?.throwIfAborted()
  return results.concat(invalid)
}
