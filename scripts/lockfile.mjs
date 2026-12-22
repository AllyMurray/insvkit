// Read Bun's locked tree directly. Neither dependency reporting job installs packages.
import assert from 'node:assert/strict'

export function lockGraph(lock) {
  const project = lock.workspaces?.['']
  assert(project && lock.packages, 'Missing Bun lockfile root')
  const nodes = new Map()
  for (const [key, [id, , metadata]] of Object.entries(lock.packages)) {
    const at = id.lastIndexOf('@')
    assert(at > 0 && metadata, 'Invalid locked package ' + key)
    nodes.set(key, { name: id.slice(0, at), version: id.slice(at + 1), metadata })
  }

  // A nested version shadows the nearest ancestor's copy, including scoped names.
  function resolve(name, parent) {
    while (parent) {
      const key = parent + '/' + name
      if (nodes.has(key)) return key
      parent = parent.replace(/(^|\/)(@[^/]+\/)?[^/]+$/, '')
    }
    assert(nodes.has(name), 'Missing locked dependency ' + name)
    return name
  }

  function edges(metadata, parent) {
    const names = Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies })
    return names.map(name => resolve(name, parent))
  }
  for (const [key, node] of nodes) node.edges = edges(node.metadata, key)
  const root = edges(project)
  const runtime = new Set(root)
  for (const key of runtime) {
    for (const target of nodes.get(key).edges) runtime.add(target)
  }
  for (const name of Object.keys(project.devDependencies ?? {})) root.push(resolve(name))
  return { root, nodes, runtime }
}
