import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../src/config.js'
import { createDisclosure } from '../src/disclosure.js'
import { createBudgetTool } from '../src/tools.js'
import { buildPrunedText } from '../src/prune.js'
import { createSnapshotStore } from '../src/store.js'
import { fakeAgent, fakeTools } from '../test-utils/fake.js'

const ID = '0123456789abcdef01234567'

function tool(name) {
  return { name, description: `Test ${name}`, parameters: { type: 'object', properties: {} } }
}

test('error excerpts keep the last actionable failure and skip statistics lines', () => {
  const fatal = 'start\n'
    + 'line\n'.repeat(1200)
    + 'validation: 0 errors\n'
    + 'line\n'.repeat(1200)
    + 'FATAL: module Z\n'
    + 'line\n'.repeat(1200)
  const fatalPlan = buildPrunedText(fatal, 6000, ID, { exitCode: 2 })
  assert.ok(fatalPlan.text.includes('FATAL: module Z'))
  assert.doesNotMatch(fatalPlan.text, /validation: 0 errors/)
  assert.match(fatalPlan.text, /\[error excerpt at offset \d+\]/)
  assert.match(fatalPlan.marker, /exitCode 2/)
  assert.ok([...fatalPlan.text].length <= 6000)

  const denied = 'start\n' + 'line\n'.repeat(1200) + 'config: Permission denied\n' + 'line\n'.repeat(1200)
  const deniedPlan = buildPrunedText(denied, 6000, ID, { exitCode: 1 })
  assert.ok(deniedPlan.text.includes('config: Permission denied'))
  assert.match(deniedPlan.marker, /exitCode 1/)
})

test('catalog names stay complete, unique, and priority-first under a tight budget', () => {
  const names = Array.from({ length: 240 }, (_, i) => `synthetic_service_tool_${String(i).padStart(3, '0')}`)
  const registry = fakeTools(['read', ...names].map(tool))
  const agent = fakeAgent(registry)
  const disclosure = createDisclosure(agent, resolveConfig({ priority_tools: [names.at(-1)] }))
  disclosure.refresh()
  const text = disclosure.catalogText(registry.getAll(agent).map(entry => entry.name))
  const lines = text.split('\n').filter(line => line.startsWith('- '))
  assert.ok(lines.length > 0)
  assert.equal(new Set(lines).size, lines.length)
  assert.ok(text.includes(names.at(-1)))
  for (const line of lines) {
    assert.match(line, /^- synthetic_service_tool_\d{3}(?:\(|$)/)
    assert.ok(!line.includes('…'))
  }
  assert.match(text, /\+\d+ more; use tool_budget search\/list/)
})

test('pagination hints omit an absent query and keep the page size', async () => {
  const names = Array.from({ length: 60 }, (_, i) => `tool_${String(i).padStart(3, '0')}`)
  const registry = fakeTools(['read', ...names].map(tool))
  const agent = fakeAgent(registry)
  const config = resolveConfig({})
  const disclosure = createDisclosure(agent, config)
  disclosure.refresh()
  const meta = createBudgetTool({ config, controller: disclosure })
  const first = await meta.execute({ action: 'list', limit: 1 })
  assert.match(first.summary, /offset=1, limit=1/)
  assert.doesNotMatch(first.summary, /query=null/)
  const filtered = await meta.execute({ action: 'search', query: 'tool_059', limit: 1 })
  assert.doesNotMatch(filtered.summary, /query=null/)
})

test('a failed promotion restores the prior promotion set and order', () => {
  const registry = fakeTools([tool('read'), tool('current'), tool('stale')])
  const agent = fakeAgent(registry)
  const disclosure = createDisclosure(agent, resolveConfig({ max_promoted_tools: 1 }))
  disclosure.refresh()
  assert.equal(disclosure.promote('current', 'session').ok, true)
  registry.remove('stale')
  disclosure.refresh()
  assert.equal(disclosure.promote('stale').ok, false)
  assert.ok(registry.getAll(agent).some(entry => entry.name === 'current'))
  assert.deepEqual([...disclosure.promotions.keys()], ['current'])
})

test('withdrawn tools leave search results and residents stop reporting already visible', () => {
  const registry = fakeTools([tool('read'), tool('stale')])
  const agent = fakeAgent(registry)
  const config = resolveConfig({})
  const disclosure = createDisclosure(agent, config)
  disclosure.refresh()
  registry.remove('stale')
  registry.remove('read')
  disclosure.refresh()
  assert.equal(disclosure.promote('read').ok, false)
  const meta = createBudgetTool({ config, controller: disclosure })
  return meta.execute({ action: 'search', query: 'stale' }).then(result => assert.deepEqual(result.tools, []))
})

test('an expired ttl promotion is removed by the same boundary that updates the restriction', () => {
  let clock = 1_000_000
  const registry = fakeTools([tool('read'), tool('current')])
  const agent = fakeAgent(registry)
  const disclosure = createDisclosure(agent, resolveConfig({ promote_ttl_minutes: 1 }), { now: () => clock })
  disclosure.refresh()
  assert.equal(disclosure.promote('current', 'ttl').ok, true)
  clock += 61_000
  disclosure.onSessionEvent({ type: 'step/start', data: { turn: 1, step: 2 } })
  disclosure.catalogText(registry.getAll(agent).map(entry => entry.name))
  disclosure.onSessionEvent({ type: 'step/end', data: { turn: 1, step: 2 } })
  assert.ok(!registry.getAll(agent).some(entry => entry.name === 'current'))
})

test('concurrent snapshots in one directory never exceed the retention budget', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-tool-budget-concurrent-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createSnapshotStore({ dir, retentionHours: 1, maxSnapshotBytes: 1024, maxRetentionBytes: 1024 })
  const saved = await Promise.allSettled(Array.from({ length: 4 }, () => store.write({ tool: 'pwsh', text: 'x'.repeat(500), agentId: 'unit' })))
  assert.ok(saved.some(result => result.status === 'fulfilled'))
  const names = (await fs.readdir(dir)).filter(name => name.endsWith('.json'))
  const total = names.reduce((sum, name) => sum + statSync(path.join(dir, name)).size, 0)
  assert.ok(total <= 1024, `total ${total} > 1024`)
})
