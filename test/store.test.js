import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createSnapshotStore } from '../src/store.js'

async function makeStore(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-tool-budget-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createSnapshotStore({
    dir,
    retentionHours: 1,
    maxSnapshotBytes: 100_000,
    maxRetentionBytes: 1_000_000,
    ...overrides,
  })
  return { dir, store }
}

test('a snapshot round-trips the exact original and is scoped to its agent', async (t) => {
  const { store } = await makeStore(t)
  const text = 'original result 😀 with details\nsecond line'
  const meta = await store.write({ agentId: 'agent-a', sessionId: 'session-a', tool: 'pwsh', text })
  assert.match(meta.id, /^[0-9a-f]{24}$/)
  assert.equal(meta.chars, [...text].length)
  assert.equal(meta.bytes, Buffer.byteLength(text))
  const record = await store.read(meta.id, { agentId: 'agent-a' })
  assert.equal(record.text, text)
  assert.equal(record.tool, 'pwsh')
  await assert.rejects(store.read(meta.id, { agentId: 'agent-b' }), error => error.code === 'SNAPSHOT_NOT_FOUND')
  await assert.rejects(store.read('../../etc/passwd', { agentId: 'agent-a' }), error => error.code === 'SNAPSHOT_INVALID_ID')
  await assert.rejects(store.read('0'.repeat(24), { agentId: 'agent-a' }), error => error.code === 'SNAPSHOT_NOT_FOUND')
})

test('expired snapshots are neither readable nor retained', async (t) => {
  let clock = 1_000_000
  const { dir, store } = await makeStore(t, { now: () => clock, retentionHours: 1 })
  const meta = await store.write({ agentId: 'a', tool: 'read', text: 'x'.repeat(100) })
  clock += 3600_000 + 1
  await assert.rejects(store.read(meta.id, { agentId: 'a' }), error => error.code === 'SNAPSHOT_EXPIRED')
  const result = await store.prune()
  assert.equal(result.removed, 1)
  assert.deepEqual(await fs.readdir(dir), [])
})

test('a snapshot larger than max_snapshot_bytes is refused without leaving a file', async (t) => {
  const { dir, store } = await makeStore(t, { maxSnapshotBytes: 64 })
  await assert.rejects(store.write({ agentId: 'a', tool: 'pwsh', text: 'x'.repeat(65) }), error => error.code === 'SNAPSHOT_TOO_LARGE')
  assert.deepEqual(await fs.readdir(dir), [])
})

test('the retention byte budget evicts the oldest expiring snapshots first', async (t) => {
  let clock = 5_000_000
  const { store, dir } = await makeStore(t, { now: () => clock, maxRetentionBytes: 2_500, maxSnapshotBytes: 100_000 })
  const first = await store.write({ agentId: 'a', tool: 'pwsh', text: 'a'.repeat(1000) })
  clock += 1000
  const second = await store.write({ agentId: 'a', tool: 'pwsh', text: 'b'.repeat(1000) })
  clock += 1000
  const third = await store.write({ agentId: 'a', tool: 'pwsh', text: 'c'.repeat(1000) })
  const remaining = (await fs.readdir(dir)).filter(name => name.endsWith('.json')).sort()
  assert.equal(remaining.length, 2)
  await assert.rejects(store.read(first.id, { agentId: 'a' }), error => error.code === 'SNAPSHOT_NOT_FOUND')
  assert.equal((await store.read(second.id, { agentId: 'a' })).text, 'b'.repeat(1000))
  assert.equal((await store.read(third.id, { agentId: 'a' })).text, 'c'.repeat(1000))
})
