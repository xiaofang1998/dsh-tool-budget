import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPrunedText, displayedText, hasSpillNotice, pruneEligibility, resultCap, withPrunedContent } from '../src/prune.js'
import { resolveConfig } from '../src/config.js'

const accepted = {
  kind: 'accept',
  content: [{ type: 'text', text: 'x'.repeat(20_000) }],
}
const result = { isError: false, value: { keep: ['me'] }, content: accepted.content, meta: { secret: 'meta' } }
const exec = { name: 'pwsh', callId: 'c1', agent: { id: 'a1' } }

test('per-tool caps override the global cap; 0 disables that tool', () => {
  const config = resolveConfig({ result_max_chars_by_tool: { pwsh: 0, read: 512 } })
  assert.equal(resultCap(config, 'pwsh'), 0)
  assert.equal(resultCap(config, 'read'), 512)
  assert.equal(resultCap(config, 'grep'), 8000)
})

test('eligibility is limited to accepted successful pure-text Agent results', () => {
  assert.equal(pruneEligibility(exec, result, accepted), true)
  assert.equal(pruneEligibility(exec, result, { kind: 'block' }), false)
  assert.equal(pruneEligibility(exec, result, { kind: 'accept', value: { replaced: true }, content: accepted.content }), false)
  assert.equal(pruneEligibility(exec, { ...result, isError: true }, accepted), false)
  assert.equal(pruneEligibility({ ...exec, parent: {} }, result, accepted), false)
  assert.equal(pruneEligibility({ ...exec, name: 'tool_budget_restore' }, result, accepted), false)
  assert.equal(pruneEligibility(exec, result, { kind: 'accept', content: [{ type: 'image', source: {} }] }), false)
  assert.equal(pruneEligibility(exec, result, { kind: 'accept', content: [{ type: 'text', text: 'a' }, { type: 'image', source: {} }] }), false)
  assert.equal(pruneEligibility({ ...exec, agent: undefined }, result, accepted), false)
})

test('pruned text stays within the cap, keeps a restore pointer, and leaves canonical data alone', () => {
  const text = displayedText(result, accepted)
  const plan = buildPrunedText(text, 256, '0123456789abcdef01234567')
  assert.equal(plan.changed, true)
  assert.ok(plan.text.length <= 256)
  assert.ok(plan.text.startsWith('x'))
  assert.ok(plan.text.includes('0123456789abcdef01234567'))
  assert.ok(plan.text.includes('original 20000 chars'))
  assert.ok(plan.text.endsWith('x'))
  const replaced = withPrunedContent(accepted, plan.text)
  assert.equal(replaced.kind, 'accept')
  assert.equal(replaced.value, undefined)
  assert.equal(result.value.keep[0], 'me')
  assert.equal(result.meta.secret, 'meta')
  assert.equal(result.isError, false)
  assert.equal(accepted.content.length, 1)
  assert.equal(accepted.content[0].text.length, 20_000)
})

test('a marker without a snapshot id never claims to be recoverable', () => {
  const plan = buildPrunedText('abcdef'.repeat(100), 256, null)
  assert.match(plan.text, /snapshot unavailable/)
  assert.doesNotMatch(plan.text, /tool_budget_restore/)
})

test('text below the cap is returned untouched and no-op plans report changed=false', () => {
  const plan = buildPrunedText('short', 256, '0123456789abcdef01234567')
  assert.equal(plan.changed, false)
  assert.equal(plan.text, 'short')
})

test('pruning preserves Unicode scalar integrity', () => {
  const text = '😀𠮷'.repeat(1000)
  const plan = buildPrunedText(text, 300, '0123456789abcdef01234567')
  assert.ok([...plan.text].length <= 300)
  assert.ok(!plan.text.includes('\uFFFD'))
  for (const character of plan.text) assert.equal(typeof character, 'string')
})

test('spill-policy footers are recognized by their complete trailing notice', () => {
  const footer = '(100 bytes omitted. Full formatted result stored at: /tmp/s.txt. Read it.)'
  assert.equal(hasSpillNotice(`preview\n\n${footer}`), true)
  assert.equal(hasSpillNotice('preview mentioning Full formatted result stored at: X without a footer'), false)
  assert.equal(hasSpillNotice('plain text'), false)
})
