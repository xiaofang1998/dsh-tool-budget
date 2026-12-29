// 回归来源：Codex 联合复核新增的工具预算边界与性能算法用例，外加纯统计行、同目录实例与线性目录选择回归。
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPrunedText, findErrorLine } from '../src/prune.js'
import { createSnapshotStore } from '../src/store.js'
import { charLength, orderHidden, renderCatalog } from '../src/catalog.js'
import { resolveConfig } from '../src/config.js'

test('含有零警告统计的同一行仍保留致命错误', () => {
  const log = 'line\n'.repeat(1800) + 'FATAL: module Z missing (0 warnings)\n' + 'line\n'.repeat(1800)
  const r = buildPrunedText(log, 6000, '0123456789abcdef01234567', { exitCode: 1 })
  assert.ok(r.text.includes('FATAL: module Z'))
  const found = findErrorLine(log, 0, [...log].length)
  assert.ok(found && found.line.includes('FATAL: module Z'))
})

test('只忽略纯统计行，真实错误在其他位置仍被选中', () => {
  for (const stats of ['validation: 0 errors', '0 errors', 'warnings: 0', 'no failures', 'error: 0', 'Tests passed: 5, 0 errors']) {
    assert.equal(findErrorLine(`header\n${stats}\ntrailer`, 0, 1000), null, stats)
  }
  for (const real of ['FATAL: module Z missing (0 warnings)', '0 errors; FATAL: crash', 'config: Permission denied (0 warnings)', 'task failed while loading']) {
    const found = findErrorLine(`header\n${real}\ntrailer`, 0, 1000)
    assert.ok(found && found.line === real, real)
  }
  const log = 'line\n'.repeat(1800) + 'config: Permission denied (0 errors)\n' + 'line\n'.repeat(1800)
  const r = buildPrunedText(log, 6000, '0123456789abcdef01234567', { exitCode: 1 })
  assert.ok(r.text.includes('config: Permission denied'))
})

test('两个已初始化的快照实例共享同一目录时保持容量和索引一致', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'budget-same-dir-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cfg = { dir, retentionHours: 1, maxSnapshotBytes: 1024, maxRetentionBytes: 1024 }
  const a = createSnapshotStore(cfg), b = createSnapshotStore(cfg)
  await a.prune(); await b.prune()
  const first = await a.write({ agentId: 'demo', tool: 'pwsh', text: 'x'.repeat(500) })
  const second = await b.write({ agentId: 'demo', tool: 'pwsh', text: 'y'.repeat(500) })
  const size = (await fs.readdir(dir)).reduce((n, f) => n + statSync(path.join(dir, f)).size, 0)
  t.diagnostic('total bytes = ' + size)
  assert.ok(size <= 1024, 'total bytes = ' + size)
  const names = (await fs.readdir(dir)).filter(name => name.endsWith('.json'))
  assert.deepEqual(names, [`${second.id}.json`])
  const survivor = names[0] === `${first.id}.json` ? { id: first.id, text: 'x'.repeat(500) } : { id: second.id, text: 'y'.repeat(500) }
  for (const store of [a, b]) {
    assert.equal((await store.read(survivor.id, { agentId: 'demo' })).text, survivor.text)
    await assert.rejects(store.read(names[0] === `${first.id}.json` ? second.id : first.id, { agentId: 'demo' }), error => error.code === 'SNAPSHOT_NOT_FOUND')
  }
})

test('三个共享目录实例交替写入也从不突破总容量', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'budget-shared-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cfg = { dir, retentionHours: 1, maxSnapshotBytes: 2048, maxRetentionBytes: 2048 }
  const stores = Array.from({ length: 3 }, () => createSnapshotStore(cfg))
  for (const store of stores) await store.prune()
  const meta = []
  for (let i = 0; i < 12; i += 1) meta.push(await stores[i % 3].write({ agentId: 'demo', tool: 'pwsh', text: String.fromCharCode(97 + i).repeat(500) }))
  const names = (await fs.readdir(dir)).filter(name => name.endsWith('.json'))
  const size = names.reduce((n, f) => n + statSync(path.join(dir, f)).size, 0)
  assert.ok(size <= 2048, 'total bytes = ' + size)
  assert.ok(names.length > 0)
  // Every surviving snapshot is readable through every instance; the shared index reflects the same evictions.
  for (const name of names) {
    const id = name.slice(0, -5)
    for (const store of stores) assert.ok((await store.read(id, { agentId: 'demo' })).text.length === 500)
  }
  for (const item of meta.slice(0, -names.length)) {
    for (const store of stores) await assert.rejects(store.read(item.id, { agentId: 'demo' }), error => error.code === 'SNAPSHOT_NOT_FOUND')
  }
})

test('新实例首次使用共享目录时会校准，看到兄弟实例或外部写入的快照', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'budget-calibrate-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cfg = { dir, retentionHours: 1, maxSnapshotBytes: 4096, maxRetentionBytes: 1_000_000 }
  const first = createSnapshotStore(cfg)
  const meta = await first.write({ agentId: 'demo', tool: 'pwsh', text: 'x'.repeat(500) })
  const seed = JSON.parse(await fs.readFile(path.join(dir, `${meta.id}.json`), 'utf8'))
  const externalId = 'f'.repeat(24)
  await fs.writeFile(path.join(dir, `${externalId}.json`), JSON.stringify({ ...seed, id: externalId }))
  const later = createSnapshotStore(cfg)
  const pruned = await later.prune()
  const sizes = (await fs.readdir(dir)).filter(name => name.endsWith('.json')).map(name => statSync(path.join(dir, name)).size)
  assert.equal(pruned.bytes, sizes.reduce((n, size) => n + size, 0))
  assert.equal((await later.read(externalId, { agentId: 'demo' })).text, 'x'.repeat(500))
})

test('目录选择与逐项重算的朴素算法结果一致，并满足优先项、完整名称和字符上限', () => {
  const entries = Array.from({ length: 240 }, (_, i) => ({
    name: `synthetic_service_tool_${String(i).padStart(3, '0')}`,
    description: `Tool ${i}`,
    parameters: i % 3 === 0 ? { type: 'object', properties: { arg: { type: 'string' } } } : { type: 'object', properties: {} },
  }))
  const header = 'Hidden tools (tool_budget):'
  const suffixFor = omitted => omitted > 0 ? `\n... +${omitted} more; use tool_budget search/list` : ''
  const chooseNaive = (names, maxChars) => {
    for (let k = names.length; k >= 1; k -= 1) {
      const suffix = suffixFor(names.length - k)
      const fixed = charLength(header) + 1 + charLength(suffix)
      let total = k - 1
      for (let i = 0; i < k; i += 1) total += charLength(names[i])
      if (total + fixed <= maxChars) return k
    }
    return 0
  }
  const priorityTools = [entries[239].name, entries[5].name]
  const sorted = orderHidden(entries, priorityTools)
  const names = sorted.map(entry => `- ${entry.name}`)
  for (const budget of [64, 90, 120, 200, 400, 800, 1200, 3000]) {
    const config = resolveConfig({ max_catalog_chars: budget, priority_tools: priorityTools, allow_implicit_describe: budget >= 800 })
    const text = renderCatalog(entries, config)
    assert.ok(charLength(text) <= budget, `budget ${budget}: got ${charLength(text)}`)
    const lines = text.split('\n').filter(line => line.startsWith('- '))
    const expected = chooseNaive(names, budget)
    assert.equal(lines.length, expected, `budget ${budget}`)
    if (expected > 0) {
      assert.ok(lines[0].startsWith(`- ${entries[239].name}`))
      if (expected > 1) assert.ok(lines[1].startsWith(`- ${entries[5].name}`))
      for (let i = 0; i < lines.length; i += 1) {
        assert.ok(lines[i] === names[i] || lines[i].startsWith(names[i] + '(') || lines[i].startsWith(names[i] + ' '), `entry ${i} at budget ${budget}`)
      }
      const nameOf = line => line.slice(2).split(/[ (]/)[0]
      assert.equal(new Set(lines.map(nameOf)).size, lines.length)
      assert.ok(text.includes(`+${entries.length - expected} more; use tool_budget search/list`))
    }
  }
})
