/** Pure result-pruning planner. Does not mutate results, decisions, or canonical values. */
import { charLength, clipChars, sliceChars } from './catalog.js'

export const RESTORE_TOOL = 'tool_budget_restore'
export const META_TOOLS = new Set(['tool_budget', RESTORE_TOOL])

// Parameters that mean the tool already pages its own output.
const PAGING_PARAMS = ['offset', 'cursor', 'page']
// Lines that carry the actionable failure. Statistics such as "0 errors" are
// deliberately excluded: they are normal output and must not spend the excerpt.
const HIGH_SIGNAL = /(?:\b(?:permission|access)\s+denied\b|\bnot\s+found\b|\bno\s+such\s+file\b|\bcannot\s+access\b|\berror\s*:|\bexception\s*:|\bfatal\b|\bpanic\b|\btraceback\b|\buncaught\b|\bunhandled\b|\bsegmentation\s+fault\b|\bout\s+of\s+memory\b|拒绝访问|无法访问|错误|异常|失败)/i
const MEDIUM_SIGNAL = /(?:\berror\b|\bexception\b|\bfailure\b|\bfailed\b|\bpanic\b|\bassertion\b|\btraceback\b)/i
const STATS_SOURCE = '\\b(?:0|no)\\s+(?:errors?|failures?|failed|problems?|warnings?)\\b|\\b(?:errors?|failures?|failed|warnings?)\\s*[:=]\\s*0\\b|\\b(?:passed|success|succeeded|total)\\b[^\\n]*\\b0\\s+(?:errors?|failures?)\\b'
const STATS_LINE = new RegExp(STATS_SOURCE, 'i')
const STATS_PHRASE = new RegExp(STATS_SOURCE, 'gi')

/** Resolve the character cap for a tool. 0 disables this tool; absent falls back globally. */
export function resultCap(config, toolName) {
  const table = config.result_max_chars_by_tool
  if (Object.prototype.hasOwnProperty.call(table, toolName)) return table[toolName]
  return config.result_max_chars
}

function isPagedResult(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return value.nextOffset !== undefined
    || value.nextCursor !== undefined
    || value.hasMore === true
    || value.truncated === true
}

/**
 * Decide whether this is a successful, accepted, pure-text Native tool result.
 * Mixed content (images/files), errors, rejected/withdrawn decisions, paged
 * tools (including `read` unless explicitly capped), and nested program calls
 * are deliberately left untouched.
 */
export function pruneEligibility(exec, result, decision, config) {
  if (!exec || !result || !decision) return false
  if (decision.kind !== 'accept') return false
  // A decision carrying its own canonical replacement cannot also carry content.
  if (Object.prototype.hasOwnProperty.call(decision, 'value')) return false
  if (result.isError === true) return false
  if (exec.parent !== undefined) return false
  if (exec.name === 'run_code' || META_TOOLS.has(exec.name)) return false
  if (exec.name === 'read') {
    const explicitReadCap = config !== undefined
      && Object.prototype.hasOwnProperty.call(config.result_max_chars_by_tool, 'read')
    if (!explicitReadCap) return false
  }
  const properties = exec.definition?.parameters?.properties
  if (properties && typeof properties === 'object' && PAGING_PARAMS.some(key => Object.prototype.hasOwnProperty.call(properties, key))) {
    return false
  }
  if (isPagedResult(result.value)) return false
  if (!exec.agent) return false
  const content = decision.content ?? result.content
  if (!Array.isArray(content) || content.length === 0) return false
  if (!content.every(block => block && block.type === 'text' && typeof block.text === 'string')) return false
  return true
}

/** Original model-visible text before our pruning. */
export function displayedText(result, decision) {
  const content = decision.content ?? result.content
  return content.map(block => block.text).join('')
}

function splitLines(text) {
  const lines = []
  let offset = 0
  for (const line of text.split('\n')) {
    lines.push({ start: offset, end: offset + charLength(line), text: line })
    offset += charLength(line) + 1
  }
  return lines
}

function lineScore(line) {
  // Ignore only a pure statistics line. A line that still carries a real failure after its
  // counters are removed (for example "FATAL ... (0 warnings)") keeps its error score.
  if (STATS_LINE.test(line) && !HIGH_SIGNAL.test(line.replace(STATS_PHRASE, ' ')) && !MEDIUM_SIGNAL.test(line.replace(STATS_PHRASE, ' '))) return 0
  if (HIGH_SIGNAL.test(line)) return 3
  if (MEDIUM_SIGNAL.test(line)) return 2
  return 0
}

/**
 * Last high-signal failure line in [after, before), else the last medium one.
 * The excerpt follows the final failure rather than the first matching word.
 */
export function findErrorLine(text, after, before) {
  const lines = splitLines(text)
  let high = null
  let medium = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.start < after || line.start >= before) continue
    const score = lineScore(line.text)
    if (score === 3) high = { index: line.start, line: line.text, lineIndex: index }
    else if (score === 2) medium = { index: line.start, line: line.text, lineIndex: index }
  }
  return high ?? medium
}

/** Expand complete lines around the chosen failure until the character budget is spent. */
function excerptAround(lines, lineIndex, budget, after, before) {
  const chosen = lines[lineIndex]
  if (chosen === undefined) return null
  let start = chosen.start
  let end = chosen.end
  if (end - start > budget) return { start, end: start + budget }
  let left = lineIndex - 1
  let right = lineIndex + 1
  for (;;) {
    let progressed = false
    if (left >= 0 && lines[left].start >= after && end - lines[left].start <= budget) {
      start = lines[left].start
      left -= 1
      progressed = true
    }
    if (right < lines.length && lines[right].end <= before && lines[right].end - start <= budget) {
      end = lines[right].end
      right += 1
      progressed = true
    }
    if (!progressed) break
  }
  return { start, end }
}

function markerFor(original, snapshotId, exitCode) {
  const recovery = snapshotId
    ? `snapshot ${snapshotId}; recover with tool_budget_restore(id="${snapshotId}", offset=0)`
    : 'snapshot unavailable; this is a preview only'
  const exit = exitCode !== null && exitCode !== 0 ? `exitCode ${exitCode}; ` : ''
  return `\n\n[tool_budget: result pruned; original ${original} chars; ${exit}${recovery}. Canonical value unchanged.]\n\n`
}

/**
 * Build the clipped text and its recovery marker.
 * @param text original displayed text
 * @param cap maximum Unicode scalar characters in the replacement
 * @param snapshotId null when no durable snapshot exists (never fabricate a restorable id)
 * @param options.exitCode non-zero process exit code: keep an excerpt around the last actionable error line
 */
export function buildPrunedText(text, cap, snapshotId, options = {}) {
  const original = charLength(text)
  if (original <= cap) return { changed: false, text, marker: '', original, keptHead: original, keptTail: 0 }
  const exitCode = Number.isInteger(options.exitCode) ? options.exitCode : null
  const marker = options.marker ?? markerFor(original, snapshotId, exitCode)
  const usable = cap - charLength(marker)
  if (usable <= 0) {
    // Config minimum 256 makes this unreachable for the default marker; stay honest if reused with a smaller cap.
    const clipped = clipChars(marker, cap)
    return { changed: true, text: clipped, marker: clipped, original, keptHead: 0, keptTail: 0 }
  }
  let textOut = null
  let keptHead = 0
  let keptTail = 0
  if (options.keepErrors || (exitCode !== null && exitCode !== 0)) {
    const head = Math.floor(usable * 0.3)
    const tail = Math.floor(usable * 0.2)
    const fixed = usable - head - tail
    if (fixed > 160) {
      const found = findErrorLine(text, head, original - tail)
      if (found !== null) {
        const separator = `\n[error excerpt at offset ${found.index}]\n`
        const separatorTail = '\n[... skipped ...]\n'
        const focus = fixed - charLength(separator) - charLength(separatorTail)
        if (focus > 80) {
          const lines = splitLines(text)
          const excerpt = excerptAround(lines, found.lineIndex, focus, head, original - tail)
          let start = excerpt?.start ?? found.index
          let end = excerpt?.end ?? Math.min(original - tail, start + focus)
          let candidate = sliceChars(text, 0, head)
            + marker
            + separator
            + sliceChars(text, start, end)
            + separatorTail
            + sliceChars(text, original - tail, original)
          // The offset digits can grow the separator; trim the excerpt tail, never the marker.
          while (charLength(candidate) > cap && end > start) {
            end -= Math.min(end - start, charLength(candidate) - cap)
            candidate = sliceChars(text, 0, head)
              + marker
              + separator
              + sliceChars(text, start, end)
              + separatorTail
              + sliceChars(text, original - tail, original)
          }
          if (charLength(candidate) <= cap) {
            textOut = candidate
            keptHead = head
            keptTail = tail
          }
        }
      }
    }
  }
  if (textOut === null) {
    keptHead = Math.floor(usable * 0.7)
    keptTail = usable - keptHead
    textOut = sliceChars(text, 0, keptHead) + marker + (keptTail > 0 ? sliceChars(text, original - keptTail, original) : '')
  }
  return { changed: true, text: textOut, marker, original, keptHead, keptTail }
}

/** Return a new decision with bounded text content. Never touches value/meta/error. */
export function withPrunedContent(decision, text) {
  return { ...decision, content: [{ type: 'text', text }] }
}

/** A complete spill-policy footer in the displayed text: pruning would break its locator. */
export function hasSpillNotice(text) {
  return text.includes(' Full formatted result stored at: ') && text.trimEnd().endsWith(')')
}
