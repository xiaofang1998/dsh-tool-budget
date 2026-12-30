import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { fakeAgent, fakeTools } from '../test-utils/fake.js'

const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const roots = { native: ['read', 'edit', 'cold'], empty: [], ptc: ['run_code'], hidden: ['cold'] }
const native = ['edit', 'read', 'tool_budget', 'tool_budget_restore']

function setup(t, start, config = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-budget-switch-'))
  const tools = fakeTools(roots[start].map(tool))
  const agent = fakeAgent(tools)
  const handlers = {}
  const sections = new Set()
  let cleanup
  agent.ctx.systemPrompt.section = section => {
    sections.add(section)
    return () => sections.delete(section)
  }
  tools.emits = () => handlers['tools/change']?.()
  // Real registry removal emits too.
  for (const key of ['register', 'restrict']) {
    const original = tools[key]
    tools[key] = arg => {
      const remove = original(arg)
      return () => { remove(); tools.emits() }
    }
  }
  apply({
    on(event, fn) { handlers[event] = fn },
    effect(fn) { cleanup = fn() },
    get() {},
  }, { ...config, storage_dir: dir })
  t.after(() => { cleanup(); rmSync(dir, { recursive: true, force: true }) })
  const create = () => handlers['agent/created']({ agent })
  create()
  function switchTo(root) {
    tools.inherited.clear()
    for (const name of roots[root]) tools.inherited.set(name, tool(name))
    tools.emits()
  }
  return {
    agent, tools, handlers, sections, switchTo, create, cleanup,
    names: () => tools.getAll(agent).map(t => t.name).sort(),
  }
}

for (const [from, to] of [
  ['native', 'native'], ['ptc', 'ptc'], ['ptc', 'native'], ['empty', 'native'],
  ['native', 'ptc'], ['native', 'empty'], ['empty', 'ptc'], ['ptc', 'empty'],
]) {
  test('root switch ' + from + ' -> ' + to, t => {
    const h = setup(t, from)
    h.switchTo(to)
    h.tools.emits()
    h.create()
    assert.deepEqual(h.names(), to === 'native' ? native : roots[to])
    assert.equal(h.sections.size, to === 'native' ? 1 : 0)
    assert.equal(h.tools.restriction === null, to !== 'native')
    if (from === to && to === 'native') assert.equal(h.tools.restrictions.length, 1)
  })
}

test('hidden-only native stays mounted until the last registration disappears', t => {
  const h = setup(t, 'hidden')
  h.tools.emits()
  assert.deepEqual(h.names(), ['tool_budget', 'tool_budget_restore'])
  assert.equal(h.tools.restrictions.length, 1)
  h.switchTo('empty')
  assert.deepEqual(h.names(), [])
  assert.equal(h.tools.restriction, null)
})

test('multiple switches, preset event, Agent disposal and plugin unload', t => {
  const h = setup(t, 'ptc')
  for (let i = 0; i < 4; i++) {
    h.switchTo('native')
    assert.deepEqual(h.names(), native)
    assert.equal(h.sections.size, 1)
    h.switchTo('ptc')
    assert.deepEqual(h.names(), ['run_code'])
    assert.equal(h.sections.size, 0)
  }
  h.tools.inherited.clear()
  h.tools.inherited.set('read', tool('read'))
  h.handlers['session/event'](h.agent.session, { type: 'agent-preset/selected' })
  assert.equal(h.sections.size, 1)
  h.handlers['agent/disposed']({ agent: h.agent })
  h.switchTo('native')
  assert.equal(h.tools.own.size, 0)
  h.create()
  assert.deepEqual(h.names(), native)
  h.cleanup()
  h.tools.emits()
  assert.equal(h.tools.own.size, 0)
  assert.equal(h.sections.size, 0)
  assert.equal(h.tools.restriction, null)
})

test('restricted preset without a recovery bridge leaves tools and output intact', async t => {
  const h = setup(t, 'empty')
  const getAll = h.tools.getAll
  h.tools.getAll = scope => getAll(scope).filter(t => t.name !== 'tool_budget_restore')
  h.switchTo('native')
  assert.deepEqual(h.names(), ['cold', 'edit', 'read'])
  assert.equal(h.sections.size, 0)
  const decision = { kind: 'accept' }
  const output = await h.handlers['tools/post-execute']({ agent: h.agent, name: 'read' },
    { content: [{ type: 'text', text: 'x'.repeat(10000) }], isError: false }, async () => decision)
  assert.equal(output, decision)
  h.tools.getAll = getAll
  h.tools.emits()
  assert.deepEqual(h.names(), native)
})

test('pruning-only mode follows native availability', t => {
  const h = setup(t, 'ptc', { disclosure_enabled: false })
  assert.deepEqual(h.names(), ['run_code'])
  h.switchTo('native')
  assert.deepEqual(h.names(), ['cold', 'edit', 'read', 'tool_budget_restore'])
  h.switchTo('ptc')
  assert.deepEqual(h.names(), ['run_code'])
})

test('unavailable root releases restrictions and retries on change', t => {
  const h = setup(t, 'native')
  const getAll = h.tools.getAll
  h.tools.getAll = () => { throw new Error('no root') }
  h.tools.emits()
  assert.equal(h.tools.own.size, 0)
  assert.equal(h.tools.restriction, null)
  h.tools.getAll = getAll
  h.tools.emits()
  assert.deepEqual(h.names(), native)
})

test('change during registration is reconciled before the next request', t => {
  const h = setup(t, 'empty')
  const register = h.tools.register
  h.tools.register = def => {
    const dispose = register(def)
    if (def.name === 'tool_budget_restore') h.switchTo('ptc')
    return dispose
  }
  h.switchTo('native')
  assert.deepEqual(h.names(), ['run_code'])
  assert.equal(h.sections.size, 0)
  assert.equal(h.tools.restriction, null)
})
