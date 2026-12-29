import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG, DEFAULT_RESIDENT_TOOLS, resolveConfig } from '../src/config.js'

test('defaults match the requested contract', () => {
  const config = resolveConfig({})
  assert.equal(config.enabled, true)
  assert.equal(config.disclosure_enabled, true)
  assert.equal(config.pruning_enabled, true)
  assert.equal(config.mode, 'auto')
  assert.equal(config.max_catalog_chars, 3000)
  assert.equal(config.max_catalog_line_params, 8)
  assert.equal(config.max_promoted_tools, 6)
  assert.equal(config.promote_scope, 'turn')
  assert.equal(config.allow_implicit_describe, false)
  assert.equal(config.result_max_chars, 8000)
  assert.deepEqual(config.result_max_chars_by_tool, { pwsh: 6000, bash: 6000 })
  assert.equal(config.retention_hours, 72)
  assert.equal(config.log_stats, false)
  assert.deepEqual([...config.resident_tools], [...DEFAULT_RESIDENT_TOOLS])
  assert.deepEqual([...config.priority_tools], [])
  assert.deepEqual([...config.always_full_schema_tools], [])
})

test('unknown keys and invalid types are rejected at the boundary', () => {
  assert.throws(() => resolveConfig({ nope: true }), /unknown/i)
  assert.throws(() => resolveConfig({ enabled: 'yes' }), TypeError)
  assert.throws(() => resolveConfig({ mode: 'ptc' }), TypeError)
  assert.throws(() => resolveConfig({ promote_scope: 'forever' }), TypeError)
  assert.throws(() => resolveConfig({ max_catalog_chars: 10 }), TypeError)
  assert.throws(() => resolveConfig({ result_max_chars_by_tool: { pwsh: 100 } }), TypeError)
  assert.throws(() => resolveConfig({ resident_tools: ['read', 'read'] }), TypeError)
  assert.throws(() => resolveConfig({ priority_tools: ['bad\nname'] }), TypeError)
})

test('per-tool caps merge over the pwsh/bash defaults and 0 disables one tool', () => {
  const config = resolveConfig({ result_max_chars_by_tool: { pwsh: 0, read: 1024 } })
  assert.deepEqual(config.result_max_chars_by_tool, { pwsh: 0, bash: 6000, read: 1024 })
  const defaults = resolveConfig({})
  assert.equal(Object.isFrozen(defaults), true)
  assert.equal(Object.isFrozen(defaults.result_max_chars_by_tool), true)
})

test('retention must allow the largest snapshot and keep a sane window', () => {
  assert.throws(() => resolveConfig({ retention_hours: 0 }), TypeError)
  assert.throws(() => resolveConfig({ max_snapshot_bytes: 1000, max_retention_bytes: 500 }), TypeError)
  const config = resolveConfig({ retention_hours: 2, promote_ttl_minutes: 5 })
  assert.equal(config.retention_hours, 2)
  assert.equal(config.promote_ttl_minutes, 5)
})
