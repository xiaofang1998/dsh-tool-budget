import test from 'node:test'
import assert from 'node:assert/strict'
import { charLength, clipChars, orderHidden, parameterSignature, publicTool, renderCatalog, sliceChars } from '../src/catalog.js'
import { resolveConfig } from '../src/config.js'

const tools = [
  { name: 'zeta', description: 'Last tool with a rather long description that should not leak into the compact line.', parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' }, c: { type: 'boolean' } }, required: ['a'] } },
  { name: 'alpha', description: 'First', parameters: { type: 'object', properties: {} } },
  { name: 'mid', description: 'Middle', parameters: { type: 'object', properties: { x: { type: 'array', items: { type: 'string' } } } } },
]

test('value-based character helpers never split surrogate pairs', () => {
  const text = 'a😀b𠮷c'
  assert.equal(charLength(text), 5)
  assert.equal(sliceChars(text, 1, 3), '😀b')
  assert.equal(clipChars('ab😀cd', 4), 'ab😀…')
  assert.equal(clipChars('abc', 0), '')
})

test('compact lines honor the parameter cap and opt-in descriptions', () => {
  const config = resolveConfig({ max_catalog_line_params: 2, allow_implicit_describe: false })
  const signature = parameterSignature(tools[0], 2)
  assert.equal(signature, 'a*:string,b?:number,+1')
  const off = renderCatalog(tools, config)
  assert.match(off, /- zeta\(a\*:string,b\?:number,\+1\)/)
  assert.doesNotMatch(off, /rather long description/)
  const on = renderCatalog(tools, resolveConfig({ max_catalog_line_params: 2, allow_implicit_describe: true }))
  assert.match(on, /rather long description/)
})

test('hidden tools are ordered by priority then name', () => {
  const ordered = orderHidden(tools, ['zeta'])
  assert.deepEqual(ordered.map(tool => tool.name), ['zeta', 'alpha', 'mid'])
  const byName = orderHidden(tools, [])
  assert.deepEqual(byName.map(tool => tool.name), ['alpha', 'mid', 'zeta'])
})

test('catalog never exceeds its character budget, across budgets and Unicode content', () => {
  const entries = Array.from({ length: 40 }, (_, index) => ({
    name: `tool_${index}_😀`,
    description: 'x'.repeat(120),
    parameters: { type: 'object', properties: { one: { type: 'string' }, two: { type: 'string' } } },
  }))
  for (const budget of [120, 200, 400, 800, 1200, 3000]) {
    const config = resolveConfig({ max_catalog_chars: budget, priority_tools: ['tool_3_😀'] })
    const text = renderCatalog(entries, config)
    assert.ok(charLength(text) <= budget, `budget ${budget}: got ${charLength(text)}`)
    if (budget >= 400) assert.match(text, /^Hidden tools/m)
  }
  const config = resolveConfig({ max_catalog_chars: 3000 })
  assert.ok(renderCatalog(entries, config).includes('tool_3_😀'))
})

test('publicTool strips callbacks and copies the schema', () => {
  const source = { name: 'x', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } }, execute() {} }
  const copy = publicTool(source)
  copy.parameters.properties.a.type = 'number'
  assert.equal(source.parameters.properties.a.type, 'string')
  assert.deepEqual(Object.keys(copy).sort(), ['description', 'name', 'parameters'])
})
