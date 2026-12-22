// Compile each runnable snippet as its own ESM consumer of the built declarations.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const docs = 'docs-site/src/content/docs'
const directory = mkdtempSync('.docs-examples-')
const files = []
try {
  for (const page of readdirSync(docs, { recursive: true })) {
    if (!page.endsWith('.mdx')) continue
    const source = readFileSync(join(docs, page), 'utf8')
    for (const [, lang, code] of source.matchAll(/^```(ts|js)\n([\s\S]*?)^```$/gm)) {
      const name = page.replaceAll('/', '-').slice(0, -4)
      const file = join(directory, name + files.length + '.' + lang)
      writeFileSync(file, code)
      files.push(file)
    }
  }
  assert.ok(files.length, 'No documentation examples found')
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc', '--ignoreConfig', '--noEmit', '--strict',
    '--allowJs', '--checkJs', '--module', 'NodeNext', '--types', 'node', ...files,
  ], { stdio: 'inherit' })
  console.log('Checked ' + files.length + ' documentation examples against insvkit.')
} finally {
  rmSync(directory, { recursive: true, force: true })
}
