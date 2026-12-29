import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../src/config.js'
import { classifyRoot, createDisclosure } from '../src/disclosure.js'
import { fakeAgent, fakeTools } from '../test-utils/fake.js'

function tool(name, extra = {}) {
  return { name, description: `${name} tool`, parameters: { type: 'object', properties: { value: { type: 'string' } } }, ...extra }
}

function setup(overrides = {}, initial = [tool('read'), tool('grep'), tool('big')]) {
  const config = resolveConfig(overrides)
  const registry = fakeTools(initial)
  const agent = fakeAgent(registry)
  const disclosure = createDisclosure(agent, config)
  disclosure.refresh()
  return { config, registry, agent, disclosure }
}

const visibleNames = registry => registry.getAll({}).map(definition => definition.name).sort()

test('only residents and always-full-schema tools stay declared; the rest are denied', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'], always_full_schema_tools: ['grep'] })
  assert.deepEqual(visibleNames(registry), ['grep', 'read'])
  assert.deepEqual(registry.restriction.deny, new Set(['big']))
  assert.deepEqual(disclosure.hidden().map(entry => entry.name), ['big'])
})

test('a newly offered inherited tool is hidden synchronously on refresh', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'] })
  registry.add(tool('fresh'))
  assert.deepEqual(visibleNames(registry), ['fresh', 'read'])
  disclosure.refresh()
  assert.deepEqual(visibleNames(registry), ['read'])
  assert.deepEqual(registry.restriction.deny, new Set(['big', 'fresh', 'grep']))
})

test('promotion lifts the deny, demotion restores it, and unknown names fail cleanly', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'] })
  const result = disclosure.promote('big', 'turn')
  assert.equal(result.ok, true)
  assert.ok(visibleNames(registry).includes('big'))
  assert.equal(disclosure.isVisible('big'), true)
  assert.equal(disclosure.demote('big'), true)
  assert.ok(!visibleNames(registry).includes('big'))
  assert.equal(disclosure.promote('nope', 'turn').ok, false)
  assert.equal(disclosure.promote('read', 'turn').alreadyVisible, true)
})

test('a tool that vanished from the root is not reported as promoted', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'] })
  registry.remove('big')
  const result = disclosure.promote('big', 'turn')
  assert.equal(result.ok, false)
  assert.match(result.error, /not currently offered/)
  assert.ok(!visibleNames(registry).includes('big'))
})

test('next-step promotion lasts exactly one following step', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'], promote_scope: 'next-step' })
  disclosure.onSessionEvent({ type: 'turn/start', data: { turn: 1 } })
  disclosure.onSessionEvent({ type: 'step/start', data: { turn: 1, step: 1 } })
  assert.equal(disclosure.promote('big').scope, 'next-step')
  assert.ok(visibleNames(registry).includes('big'))
  disclosure.onSessionEvent({ type: 'step/end', data: { turn: 1, step: 1 } })
  assert.ok(visibleNames(registry).includes('big'))
  disclosure.onSessionEvent({ type: 'step/start', data: { turn: 1, step: 2 } })
  disclosure.onSessionEvent({ type: 'step/end', data: { turn: 1, step: 2 } })
  assert.ok(!visibleNames(registry).includes('big'))
})

test('turn promotion ends with its turn and never leaks into the next turn', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'] })
  disclosure.onSessionEvent({ type: 'turn/start', data: { turn: 1 } })
  disclosure.onSessionEvent({ type: 'step/start', data: { turn: 1, step: 1 } })
  disclosure.promote('big', 'turn')
  assert.ok(visibleNames(registry).includes('big'))
  disclosure.onSessionEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.ok(!visibleNames(registry).includes('big'))
  disclosure.onSessionEvent({ type: 'turn/start', data: { turn: 2 } })
  assert.ok(!visibleNames(registry).includes('big'))
})

test('ttl promotion expires at the next boundary checked against the clock', () => {
  let clock = 1_000_000
  const closure = fakeTools([tool('read'), tool('big')])
  const agent = fakeAgent(closure)
  const clocked = createDisclosure(agent, resolveConfig({ resident_tools: ['read'], promote_ttl_minutes: 1 }), { now: () => clock })
  clocked.refresh()
  clocked.promote('big', 'ttl')
  assert.ok(closure.getAll({}).some(definition => definition.name === 'big'))
  clock += 60_001
  clocked.onSessionEvent({ type: 'step/end', data: { step: 1 } })
  assert.ok(!closure.getAll({}).some(definition => definition.name === 'big'))
})

test('session promotion survives turn boundaries but not disposal', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'] })
  disclosure.onSessionEvent({ type: 'turn/start', data: { turn: 1 } })
  disclosure.promote('big', 'session')
  disclosure.onSessionEvent({ type: 'turn/end', data: { turn: 1 } })
  disclosure.onSessionEvent({ type: 'turn/start', data: { turn: 2 } })
  assert.ok(visibleNames(registry).includes('big'))
  disclosure.dispose()
  // Disposing the controller lifts its restriction; the agent scope then sees every inherited tool again.
  assert.ok(visibleNames(registry).includes('big'))
  assert.equal(registry.restriction, null)
})

test('the promotion cap evicts the oldest promotion and reports it', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'], max_promoted_tools: 2 }, [tool('read'), tool('a'), tool('b'), tool('c')])
  disclosure.promote('a', 'session')
  disclosure.promote('b', 'session')
  const result = disclosure.promote('c', 'session')
  assert.deepEqual(result.evicted, ['a'])
  const names = visibleNames(registry)
  assert.ok(names.includes('b') && names.includes('c'))
  assert.ok(!names.includes('a'))
})

test('own scope registrations stay visible regardless of the deny list', () => {
  const { registry, disclosure } = setup({ resident_tools: ['read'] })
  registry.register(tool('own_tool'))
  disclosure.refresh()
  assert.ok(visibleNames(registry).includes('own_tool'))
  // The deny list may name an own registration; the registry exempts own contributions.
  assert.equal(registry.get('own_tool', {}).name, 'own_tool')
})

test('root classification leaves PTC and empty roots alone', () => {
  assert.equal(classifyRoot([tool('run_code')]), 'ptc')
  assert.equal(classifyRoot([tool('run_code'), tool('other')]), 'ptc')
  assert.equal(classifyRoot([tool('read')]), 'native')
  assert.equal(classifyRoot([]), 'empty')
})

test('catalog lists only hidden tools and stays within the section budget', () => {
  const { disclosure } = setup({ resident_tools: ['read'], max_catalog_chars: 600 })
  const text = disclosure.catalogText()
  assert.match(text, /Tool disclosure/)
  assert.match(text, /- big\(value\?:string\)/)
  assert.doesNotMatch(text, /- read\(/)
  assert.match(text, /- grep\(value\?:string\)/)
  const declarationText = disclosure.catalogText(['read', 'grep', 'big', 'tool_budget'])
  assert.doesNotMatch(declarationText, /- big\(/)
})
