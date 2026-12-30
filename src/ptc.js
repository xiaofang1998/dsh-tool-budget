import { charLength } from './catalog.js'
import { buildPrunedText, hasSpillNotice, withPrunedContent } from './prune.js'
// Hoist repeated leaf object types inside complete declarations only. Quoted
// literals are opaque. Aliases are documentation, never executable bindings.
function shareTypes(parts, original) {
  const leaf = /"(?:[^"\\]|\\.)*"|\{(?:[^{}"\\]|"(?:[^"\\]|\\.)*")*\}/g
  const count = new Map(), aliases = new Map()
  for (const p of parts) if (p.signature) {
    for (const [type] of p.signature.matchAll(leaf)) if (type.startsWith('{') && type.length >= 120)
      count.set(type, (count.get(type) ?? 0) + 1)
  }
  if (!original.includes('DshShape')) {
    for (const [type, n] of count) if (n > 1) aliases.set(type, 'DshShape' + (aliases.size + 1))
  }
  let definitions = aliases.size ? '\n```ts\n' + [...aliases].map(([type, name]) => 'type ' + name + ' = ' + type).join('\n') + '\n```\n' : ''
  return parts.map(p => {
    if (!p.signature) return p.raw
    const prefix = definitions
    definitions = ''
    return prefix + p.description + '```ts\n' + p.signature.replace(leaf, token => aliases.get(token) ?? token) + '\n```' + p.space
  }).join('')
}

const sdkCache = new WeakMap()
function agentSdk(agent, text) {
  if (!agent || typeof agent !== 'object' || typeof text !== 'string') return compactSdk(text)
  const previous = sdkCache.get(agent)
  if (previous?.source === text) return previous.output
  const output = compactSdk(text)
  sdkCache.set(agent, {source: text, output})
  return output
}

// Operate only on complete DSH PTC declarations. Keep parameter and typical result
// types, descriptions, SDK examples and access rules. Never alter registrations.
export function compactSdk(text) {
  if (typeof text !== 'string') return text
  const parts = text.split(/(?=^Available `run_code` tool `)/m)
  if (parts.length < 2) return text
  const parsed = parts.map(part => {
    const m = /^Available `run_code` tool `([\w$-]+)`:\n(?:\n([^\n]*)\n)?```ts\n(tools\.[\w$]+: \(args: [\s\S]*?\) => Promise<[^\x60]*?>)\n```(\n*)$/.exec(part.replace(/^([ \t]*)\/\*\* [^\n]*? \*\/\n/gm, ''))
    if (!m || !m[3].startsWith('tools.' + m[1] + ': ')) return { raw: part }
    // Only normalize whitespace outside quoted literals.
    const type = m[3].replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : ' ')
    const boundary = type.indexOf(') => Promise<')
    const signature = boundary >= 0 && type.length - boundary > 1600
      ? type.slice(0, boundary) + ') => Promise<unknown>' : type
    return {description: m[2] ? m[2] + '\n' : '', signature, space:m[4]}
  })
  const compact = shareTypes(parsed, text)
  return compact.length < text.length ? compact : text
}

export async function compactAssembly(_assembly, _context, next) {
  const result = await next()
  if (!result?.sections?.some(s => s.name === 'tools:sdk')) return result
  return { ...result, sections: result.sections.map(s => s.name === 'tools:sdk'
    ? { ...s, text: agentSdk(_context?.toolStep?.agent, s.text) } : s) }
}

// Look only at completed visible text, never reasoning. Never parse tool args.
export function malformedText(text) {
  if (typeof text !== 'string') return false
  // A dangling parameter terminator followed by both program fields and a
  // bare call terminator. A complete example or a fenced transcript is valid.
  if (text.includes('</｜DSML｜ calls>') && !text.includes('```')
    && !text.includes('<｜DSML｜ calls>') && !text.includes('<｜DSML｜ invoke')
    && text.indexOf('</｜DSML｜ parameter>') >= 0
    && text.indexOf('</｜DSML｜ parameter>') < text.indexOf('<｜DSML｜ parameter')
    && /<｜DSML｜ parameter name="code"(?: string="true")?>/.test(text)
    && /<｜DSML｜ parameter name="description"(?: string="true")?>/.test(text)
    && /<\/｜DSML｜ parameter>\s*<\/｜DSML｜ invoke>\s*<\/｜DSML｜ calls>\s*$/.test(text)) return true
  if (!text.includes('</thinking>')) return false
  const match = /(?:<\/thinking>\s*){24}/.exec(text)
  if (!match || text.slice(0, match.index).includes('```')) return false
  return /<parameter\s+name=["'](?:code|description)["']>/.test(text.slice(match.index))
    || /^(?:\s*<\/thinking>){64,}\s*$/.test(text)
}

export function installStreamGuard(ctx, warn) {
  const attempts = new WeakMap()
  const retried = new WeakMap()
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!agent || !frame) return
    if (frame.type === 'start') {
      attempts.set(agent, { id: frame.attemptId, bad: false, tool: false, reasoning: false, other: false })
      return
    }
    const state = attempts.get(agent)
    if (!state || state.id !== frame.attemptId) return
    if (frame.type === 'end') { attempts.delete(agent); return }
    const c = frame.chunk
    if (c?.blockType === 'tool-call' || c?.block?.type === 'tool-call') state.tool = true
    if (c?.type !== 'block-end') return
    if (c.block?.type === 'reasoning') state.reasoning = true
    else state.other = true
    if (c.block?.type === 'text') state.bad ||= malformedText(c.block.text)
  }, { global: true })
  ctx.on('agent/request-finish', async (p, next) => {
    const action = await next()
    const s = attempts.get(p.agent)
    if (action || p.signal?.aborted || p.reason?.kind !== 'stop' || !s || s.tool || s.id !== p.attemptId) return action
    // A completed reasoning block alone cannot deliver an answer. Inspect types only.
    const noAnswer = s.reasoning && !s.other && p.usage?.outputTokens > 0
    if (!s.bad && !noAnswer) return action
    const key = p.turn + '/' + p.step
    if (retried.get(p.agent) === key) {
      throw new Error('DSH received repeated malformed or missing answers after one retry. No tool call was dispatched for this step.')
    }
    retried.set(p.agent, key)
    warn(noAnswer ? 'reasoning-only stop; retrying step once' : 'malformed plain text without a tool call; retrying step once')
    return { kind: 'retry' }
  }, { global: true })
}

// Navigation hints from the already displayed text. No file access or
// assumptions about the language, working directory or file freshness.
export function navigationMarker(text, room) {
  const fallback = '\n[… omitted …]\n'
  if (room < 1500) return fallback
  const max = Math.min(850, Math.floor(room / 8))
  const entries = []
  let size = 0, names = 0
  for (const line of text.split('\n')) {
    const heading = /^={2,}\s+(.{1,140}?)\s+={2,}\s*$/.exec(line)
    const match = /^\s*(\d{1,8})[:| \t]\s*(?:(?:export|default|async|static|function|class|def|fn|const|let|var|public|private)\s+)*([a-zA-Z_$][\w$]{0,63})\s*(?:\([^()]{0,160}\)\s*[{:]|=\s*(?:async\s*)?(?:function\b|\([^()]{0,160}\)\s*=>))/.exec(line)
    if (!heading && (!match || /^(?:if|switch|while|catch|for|with)$/.test(match[2]))) continue
    const entry = heading ? heading[1] : match[1] + ':' + match[2]
    if (size + entry.length + 2 > max) { entries.push('…'); break }
    size += entry.length + 2
    entries.push(entry)
    if (match) names++
  }
  return names >= 2 ? '\n[… omitted … | source hints: ' + entries.join(' ') + ']\n' : fallback
}

// Keep paths visible when a program reports several files in one call.
// Only regroup contiguous hits; never reorder, evaluate or decode their text.
export function compactHits(text) {
  if (!text.includes('lineNumber:') && !/:\d+: /.test(text)) return text
  let previous = '', hits = 0
  const rows = text.replace(/^  \{\r?\n    path: (['"].*['"]),\r?\n    lineNumber: (\d+),\r?\n    line: (.+)\r?\n  \},?\r?$/gm,
    (_, path, num, line) => path + ':' + num + ': ' + line)
  const grouped = rows.split('\n').map(line => {
    const match = /^((?:[A-Za-z]:)?[^:\n]{1,350}\.[a-zA-Z0-9]{1,12}['"]?):(\d+): (.*)$/.exec(line)
    if (!match) { previous = ''; return line }
    hits++
    const prefix = match[1] === previous ? '' : match[1] + '\n'
    previous = match[1]
    return prefix + match[2] + ': ' + match[3]
  }).join('\n')
  return hits >= 8 && grouped.length + 256 < text.length ? grouped : text
}

// A directory listing often spends more space on the repeated absolute
// directory than on names. Factor only literal directory components, without
// resolving or normalizing any path. Keep non-path lines in their positions.
export function compactPaths(text) {
  if (!/^(?:[A-Za-z]:[\\/]|\/)/m.test(text)) return text
  const rows = text.split('\n')
  let changed = false
  const pathRow = /^(?:[A-Za-z]:[\\/]|\/(?!\/))[^\r\n:*?"<>|]+\r?$/
  for (let i = 0; i < rows.length;) {
    if (!pathRow.test(rows[i])) { i++; continue }
    const first = i++
    let prefix = rows[first]
    while (i < rows.length && pathRow.test(rows[i])) {
      const line = rows[i++]
      let j = 0
      while (j < prefix.length && prefix[j] === line[j]) j++
      prefix = prefix.slice(0, j)
    }
    prefix = prefix.slice(0, Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\')) + 1)
    if (i - first < 8 || prefix.length < 10) continue
    for (let j = first; j < i; j++) rows[j] = rows[j].slice(prefix.length)
    rows[first] = '[paths relative to ' + prefix + ']\n' + rows[first]
    rows[i-1] += '\n[end paths]'
    changed = true
  }
  return changed ? rows.join('\n') : text
}

// PTC programs frequently print multiple read().lines arrays without file
// headings. Treat a return to 1 as a boundary only for ordered numbered runs.
function sourceSections(text) {
  const parts = text.split(/(?=^={2,}[^=\r\n].{0,140}={2,}\r?$|^<path>[^<\r\n]+<\/path>\r?$)/m)
  if (parts.length > 1) return parts
  const blocks = text.split(/(?=^1[:| \t][^\n]*\n2[:| \t][^\n]*\n3[:| \t])/m)
  if (blocks.length < 2 || blocks.length > 12) return parts
  if (!blocks.every(block => /^1[:| \t]/.test(block))) return parts
  return blocks
}

export function programExcerpt(text, room) {
  const plan = (chunk, size) => buildPrunedText(chunk, size, null,
    { marker: navigationMarker(chunk, size), keepErrors: true }).text
  const sections = sourceSections(text)
  if (sections.length < 2 || sections.length > 12 || room < sections.length * 900) return plan(text, room)
  // Short files keep their complete output, larger files share the rest.
  const sizes = sections.map(charLength)
  let remaining = room
  for (const [rank, index] of sections.map((_, i) => i).sort((a,b) => sizes[a]-sizes[b]).entries()) {
    sizes[index] = Math.min(sizes[index], Math.floor(remaining / (sections.length - rank)))
    remaining -= sizes[index]
  }
  return sections.map((part,i) => plan(part, sizes[i])).join('')
}

// Only the final display returned by run_code is bounded. Keep the value and
// all inner calls intact. The official spill service owns session isolation.
export async function previewProgram(ctx, exec, result, decision, cap, warn) {
  if (!cap || exec.parent !== undefined || result?.isError || decision?.kind !== 'accept'
    || Object.hasOwn(decision, 'value') || exec.signal?.aborted) return decision
  const blocks = decision.content ?? result?.content
  if (!Array.isArray(blocks) || !blocks.every(b => b?.type === 'text' && typeof b.text === 'string')) return decision
  const text = blocks.map(b=>b.text).join('')
  if (text.length <= Math.min(4800, cap) || hasSpillNotice(text)) return decision
  const grouped = compactHits(text)
  const compact = compactPaths(grouped)
  if (charLength(text) <= cap && (compact === text || compact.length > text.length * 0.8)) return decision
  const sessionId = exec.agent?.session?.header?.id
  if (!sessionId || !exec.callId) return decision
  try {
    const store = ctx.get('spillStore', false)
    if (!store?.saveText) return decision
    const ref = await store.saveText({
      owner: { sessionId },
      source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'result' },
      suggestedName: exec.name + '.txt', content: text,
    })
    if (!ref?.locator || !ref.retrievalHint || exec.signal?.aborted) return decision
    const footer = '\n\n(Preview only. Full formatted result stored at: ' + ref.locator + '. ' + ref.retrievalHint + ')'
    const room = cap - charLength(footer)
    if (room < 512) return decision
    // Keep the base directory attached to every relative path. If a
    // listing would itself be cut, use the original absolute paths.
    const display = compact !== grouped && charLength(compact) > room ? grouped : compact
    const excerpt = programExcerpt(display, room)
    if (excerpt.length + footer.length >= text.length) return decision
    return withPrunedContent(decision, excerpt + footer)
  } catch {
    warn('could not save program output; keeping full result')
    return decision
  }
}
