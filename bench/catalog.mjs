/** Measure snapshot-store write cost and catalog rendering after the prefix-scan fix. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSnapshotStore } from '../src/store.js'
import { renderCatalog } from '../src/catalog.js'
import { resolveConfig } from '../src/config.js'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-budget-'))
const fmt = ms => Number(ms.toFixed(2))
try {
  const cfg = { dir: tmp, maxSnapshotBytes: 8388608, maxRetentionBytes: 67108864, retentionHours: 72 }
  const data = { agentId: 'demo', tool: 'pwsh', text: 'x'.repeat(10000) }
  const first = await createSnapshotStore(cfg).write(data)
  const seed = JSON.parse(fs.readFileSync(path.join(tmp, first.id + '.json')))
  for (let k = 1; k < 1000; k++) {
    const id = k.toString(16).padStart(24, '0')
    fs.writeFileSync(path.join(tmp, id + '.json'), JSON.stringify({ ...seed, id }))
  }
  const store = createSnapshotStore(cfg)
  const start = performance.now()
  await store.prune()
  const scanMs = fmt(performance.now() - start), times = []
  for (let i = 0; i < 65; i++) { const a = performance.now(); await store.write(data); times.push(fmt(performance.now() - a)) }
  console.log({ scanMs, medianWriteMs: times.toSorted((a, b) => a - b)[32], write64Ms: times[63] })
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }
const cfg = resolveConfig({})
for (const count of [240, 1000, 2000]) {
  const entries = Array.from({ length: count }, (_, i) => ({ name: 'synthetic_service_tool_' + String(i).padStart(4, '0') }))
  const times = []
  for (let k = 0; k < 5; k++) {
    const t = performance.now()
    renderCatalog(entries, cfg)
    times.push(fmt(performance.now() - t))
  }
  console.log({ count, medianCatalogMs: times.toSorted((a, b) => a - b)[2] })
}
