import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { resolveConfig } from '../src/config.js'
import { createDisclosure } from '../src/disclosure.js'
import { createBudgetTool } from '../src/tools.js'
import { buildPrunedText, pruneEligibility } from '../src/prune.js'
import { fakeAgent, fakeTools } from '../test-utils/fake.js'
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

function tool(name) {
  return { name, description: `Test ${name}`, parameters: { type: 'object', properties: {} }, type: 'object' }
}

function makeHost(config = {}) {
  const tools = fakeTools(['read', 'pwsh', 'cold'].map(tool))
  const agent = fakeAgent(tools)
  agent.ctx.systemPrompt.section = () => () => {}
  const handlers = {}
  const ctx = {
    on(event, fn) { handlers[event] = fn },
    get(key) { return key === 'agents' ? { list: () => [agent] } : undefined },
    effect(fn) { fn() },
  }
  apply(ctx, { storage_dir: path.join(os.tmpdir(), `dsh-tool-budget-extra-${process.pid}-${Math.random().toString(16).slice(2)}`), ...config })
  return {
    tools, agent, handlers,
    async run(name, text, value = {}, definition) {
      const result = { content: [{ type: 'text', text }], isError: false, value }
      const decision = await handlers['tools/post-execute']({ name, agent, definition }, result, async () => ({ kind: 'accept' }))
      return { decision, text: (decision.content ?? result.content).map(block => block.text).join('') }
    },
  }
}

test('four feature combinations and disabled behaviour', async (t) => {
  for (const disclosure_enabled of [false, true]) {
    for (const pruning_enabled of [false, true]) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-tool-budget-combo-'))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const host = makeHost({ storage_dir: dir, disclosure_enabled, pruning_enabled })
      assert.equal(host.tools.get('tool_budget', host.agent) !== undefined, disclosure_enabled, `tool_budget for ${disclosure_enabled}/${pruning_enabled}`)
      assert.equal(host.tools.get('tool_budget_restore', host.agent) !== undefined, pruning_enabled, `restore for ${disclosure_enabled}/${pruning_enabled}`)
      const output = await host.run('pwsh', 'x'.repeat(13_000))
      if (pruning_enabled) assert.ok(output.text.length <= 8000 && output.text.includes('tool_budget_restore'))
      else assert.equal(output.text.length, 13_000)
    }
  }
})

test('disabled leaves the model-visible result untouched and registers nothing', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-tool-budget-off-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = makeHost({ storage_dir: dir, enabled: false })
  assert.equal(host.tools.own.size, 0)
  assert.equal(host.handlers['tools/post-execute'], undefined)
  assert.equal(host.handlers['agent/created'], undefined)
})

test('two successive promotions stay visible (re-entrant tools/change regression)', (t) => {
  const config = resolveConfig({ resident_tools: ['read'] })
  const registry = fakeTools([tool('read'), tool('a'), tool('b')])
  const agent = fakeAgent(registry)
  const disclosure = createDisclosure(agent, config)
  registry.emits = () => disclosure.refresh()
  disclosure.refresh()
  assert.equal(disclosure.promote('a', 'session').ok, true)
  assert.equal(disclosure.promote('b', 'session').ok, true)
  const visible = registry.getAll(agent).map(definition => definition.name)
  assert.ok(visible.includes('a') && visible.includes('b'), `visible: ${visible.join(', ')}`)
  disclosure.dispose()
})

test('pruned results keep the error excerpt within the cap and keep canonical data', () => {
  const text = 'exit code 1\n' + 'line\n'.repeat(3000) + 'ERROR: build failed at module Z\n' + 'line\n'.repeat(3000)
  const plan = buildPrunedText(text, 6000, '0123456789abcdef01234567', { exitCode: 1 })
  assert.ok([...plan.text].length <= 6000)
  assert.ok(plan.text.includes('build failed at module Z'))
  assert.match(plan.marker, /exitCode 1/)
})

test('default pruning leaves read and paged results alone, explicit caps re-enable a tool', () => {
  const config = resolveConfig({})
  const accepted = { kind: 'accept' }
  const result = { isError: false, content: [{ type: 'text', text: 'x'.repeat(10_000) }], value: {} }
  assert.equal(pruneEligibility({ name: 'read', agent: { id: 'a' } }, result, accepted, config), false)
  assert.equal(pruneEligibility({ name: 'pwsh', agent: { id: 'a' }, definition: { parameters: { properties: { offset: { type: 'number' } } } } }, result, accepted, config), false)
  assert.equal(pruneEligibility({ name: 'pwsh', agent: { id: 'a' } }, { ...result, value: { nextOffset: 10 } }, accepted, config), false)
  assert.equal(pruneEligibility({ name: 'pwsh', agent: { id: 'a' } }, result, accepted, resolveConfig({ result_max_chars_by_tool: { read: 1000 } })), true)
})

test('list pages full names and search finds the purpose', async () => {
  const config = resolveConfig({})
  const names = Array.from({ length: 240 }, (_, index) => `synthetic_service_tool_${String(index).padStart(3, '0')}`)
  const registry = fakeTools(['read', ...names].map(tool))
  const agent = fakeAgent(registry)
  const disclosure = createDisclosure(agent, config)
  disclosure.refresh()
  const meta = createBudgetTool({ config, controller: disclosure })
  const first = await meta.execute({ action: 'list' })
  assert.equal(first.tools.length, 50)
  assert.equal(first.total, 240)
  assert.equal(first.nextOffset, 50)
  assert.ok(first.summary.includes(names[0]))
  assert.ok(!first.summary.includes(names[239]))
  const last = await meta.execute({ action: 'list', offset: 220 })
  assert.deepEqual(last.tools.slice(-1), [names[239]])
  assert.equal(last.nextOffset, null)
  const found = await meta.execute({ action: 'search', query: 'tool_123' })
  assert.deepEqual(found.tools, [names[123]])
  assert.match(found.summary, /synthetic_service_tool_123/)
  assert.ok(Array.from(meta.output.render({}, first)[0].text).length > 100)
})
test('list and search keep callable names complete while clipping only trailing detail', async () => {
  const longName = 'tool_' + 'a'.repeat(160) + '_full'
  const longDescription = 'detail '.repeat(80)
  const registry = fakeTools([
    { name: 'read', description: 'resident', parameters: { type: 'object', properties: {} } },
    { name: longName, description: 'long name', parameters: { type: 'object', properties: {} } },
    { name: 'short_tool', description: longDescription, parameters: { type: 'object', properties: { alpha: { type: 'string' } } } },
  ])
  const agent = fakeAgent(registry)
  const config = resolveConfig({})
  const disclosure = createDisclosure(agent, config)
  disclosure.refresh()
  const meta = createBudgetTool({ config, controller: disclosure })
  for (const action of ['list', 'search']) {
    const result = await meta.execute({ action, query: '_full' })
    assert.ok(result.tools.includes(longName))
    assert.ok(result.summary.includes(longName), `${action} truncated the callable name`)
  }
  const short = await meta.execute({ action: 'list', query: 'short_tool' })
  const line = short.summary.split('\n').find(item => item.startsWith('- short_tool'))
  assert.ok(line.startsWith('- short_tool('))
  assert.ok([...line].length <= 162, `detail line too long: ${[...line].length}`)
  assert.ok(!line.includes(longDescription))
})

test('store cleanup keeps foreign JSON and rejects a snapshot larger than the budget with a clear message', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-tool-budget-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'project.json'), '{"example":"unrelated"}')
  const { createSnapshotStore } = await import('../src/store.js')
  const store = createSnapshotStore({ dir, maxSnapshotBytes: 1024, maxRetentionBytes: 1024, retentionHours: 1 })
  await assert.rejects(store.write({ agentId: 't', tool: 'pwsh', text: 'x'.repeat(1000) }), /size|retention|capacity|bytes/i)
  assert.deepEqual((await readdir(dir)).sort(), ['project.json'])
  await store.prune()
  assert.equal(await readFile(path.join(dir, 'project.json'), 'utf8'), '{"example":"unrelated"}')
})
