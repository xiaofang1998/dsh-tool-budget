/** Pure progressive-disclosure catalog rendering. Counts are Unicode scalar values. */

export function charLength(value) {
  let count = 0
  for (const _ of value) count += 1
  return count
}

/** Slice by Unicode scalar values; never splits a surrogate pair. Zero-based [start, end). */
export function sliceChars(value, start = 0, end = charLength(value)) {
  if (start >= end) return ''
  let index = 0
  let out = ''
  for (const ch of value) {
    if (index >= end) break
    if (index >= start) out += ch
    index += 1
  }
  return out
}

export function clipChars(value, max) {
  if (max <= 0) return ''
  if (charLength(value) <= max) return value
  if (max === 1) return '…'
  return sliceChars(value, 0, max - 1) + '…'
}

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function typeLabel(schema) {
  if (!schema || typeof schema !== 'object') return 'any'
  if (Array.isArray(schema.enum)) return 'enum'
  const type = schema.type
  if (Array.isArray(type)) return type.join('|')
  if (typeof type === 'string') {
    if (type === 'array' && schema.items && typeof schema.items === 'object') {
      return `array<${typeLabel(schema.items)}>`
    }
    return type
  }
  if (schema.oneOf || schema.anyOf) return 'variant'
  return 'any'
}

/** Compact parameter summary derived from the public JSON Schema, ignoring examples and defaults. */
export function parameterSignature(definition, maxParams) {
  const schema = definition?.parameters
  const properties = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
    ? Object.entries(schema.properties)
    : []
  if (properties.length === 0) return ''
  if (maxParams === 0) return `+${properties.length}`
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const shown = properties.slice(0, maxParams).map(([name, spec]) => {
    const mark = required.has(name) ? '*' : '?'
    return `${name}${mark}:${typeLabel(spec)}`
  })
  if (properties.length > maxParams) shown.push(`+${properties.length - maxParams}`)
  return shown.join(',')
}

/** Stable order: configured priority order first, then code-point name order. */
export function orderHidden(entries, priorityTools = []) {
  const priority = new Map(priorityTools.map((name, index) => [name, index]))
  return [...entries].sort((left, right) => {
    const a = priority.get(left.name)
    const b = priority.get(right.name)
    if (a !== undefined || b !== undefined) {
      if (a === undefined) return 1
      if (b === undefined) return -1
      if (a !== b) return a - b
    }
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  })
}

/**
 * Render only tools that are hidden from full schema exposure. Complete names
 * are fitted first; signatures and descriptions spend only what is left. A
 * truncated catalog lists fewer entries with a remaining count, never partial
 * or duplicated name fragments. Deterministic, priority ordered first, and
 * never longer than maxChars.
 */
export function renderCatalog(entries, config) {
  const maxChars = config.max_catalog_chars
  if (!entries || entries.length === 0) return ''
  if (maxChars <= 0) return ''
  const sorted = orderHidden(entries, config.priority_tools)
  const n = sorted.length
  const header = 'Hidden tools (tool_budget):'
  const names = sorted.map(entry => `- ${entry.name}`)
  const suffixFor = omitted => omitted > 0 ? `\n... +${omitted} more; use tool_budget search/list` : ''
  let chosen = 0
  let leftover = 0
  // Cumulative name lengths keep the search linear: total(k) = sum(lengths[0..k)) + (k - 1) newlines.
  const nameTotals = []
  let nameSum = 0
  for (let i = 0; i < n; i += 1) {
    nameSum += charLength(names[i])
    nameTotals.push(nameSum)
  }
  for (let k = n; k >= 1; k -= 1) {
    const suffix = suffixFor(n - k)
    const fixed = charLength(header) + 1 + charLength(suffix)
    const namesTotal = nameTotals[k - 1] + (k - 1)
    if (namesTotal + fixed <= maxChars) {
      chosen = k
      leftover = maxChars - fixed - namesTotal
      break
    }
  }
  if (chosen === 0) {
    // Very small budgets: retain an honest count without exceeding the budget.
    const fallback = `Hidden tools: +${n} more; use tool_budget search/list.`
    if (charLength(fallback) <= maxChars) return fallback
    return sliceChars(fallback, 0, maxChars)
  }
  const lines = []
  for (let i = 0; i < chosen; i += 1) {
    const entry = sorted[i]
    let line = names[i]
    const params = parameterSignature(entry, config.max_catalog_line_params)
    const add = charLength(params) + 2
    if (add <= leftover) {
      line += `(${params})`
      leftover -= add
    }
    if (config.allow_implicit_describe) {
      const summary = collapse(entry.description)
      if (summary !== '' && leftover > 0) {
        const add = charLength(summary) + 1
        if (add <= leftover) {
          line += ' ' + summary
          leftover -= add
        } else {
          const room = leftover - 1
          if (room > 0) {
            line += ' ' + clipChars(summary, room)
            leftover = 0
          }
        }
      }
    }
    lines.push(line)
  }
  const suffix = suffixFor(n - chosen)
  const text = header + '\n' + lines.join('\n') + suffix
  if (charLength(text) <= maxChars) return text
  // Defensive: allocations above are budgeted, but never return an oversized catalog.
  return sliceChars(text, 0, maxChars)
}

/** Build the show/list description, bounded by max_describe_chars. */
export function renderDescription(value, maxChars) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (charLength(text) <= maxChars) return { text, truncated: false }
  const marker = '\n... description truncated ...'
  if (maxChars <= charLength(marker)) return { text: sliceChars(marker, 0, maxChars), truncated: true }
  return { text: sliceChars(text, 0, maxChars - charLength(marker)) + marker, truncated: true }
}

/** Safe public projection of a registered definition (never serializes callbacks). */
export function publicTool(definition) {
  return {
    name: definition.name,
    description: typeof definition.description === 'string' ? definition.description : '',
    parameters: definition.parameters && typeof definition.parameters === 'object'
      ? JSON.parse(JSON.stringify(definition.parameters))
      : { type: 'object', properties: {} },
  }
}
