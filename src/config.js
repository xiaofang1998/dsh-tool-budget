/** Configuration defaults and strict validation. No runtime dependencies. */

export const DEFAULT_RESIDENT_TOOLS = Object.freeze([
  'pwsh', 'bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ask_user_question',
])

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  disclosure_enabled: true,
  pruning_enabled: true,
  ptc_preview_chars: 12000,
  compact_ptc_sdk: true,
  retry_malformed_text: true,
  mode: 'auto',
  max_catalog_chars: 3000,
  max_catalog_line_params: 8,
  max_promoted_tools: 6,
  promote_scope: 'turn',
  allow_implicit_describe: false,
  result_max_chars: 8000,
  result_max_chars_by_tool: Object.freeze({ pwsh: 6000, bash: 6000 }),
  retention_hours: 72,
  log_stats: false,
  resident_tools: DEFAULT_RESIDENT_TOOLS,
  always_full_schema_tools: Object.freeze([]),
  priority_tools: Object.freeze([]),
  // Optional extensions. They have documented defaults and are omitted unless overridden.
  max_describe_chars: 16000,
  promote_ttl_minutes: 15,
  storage_dir: null,
  max_snapshot_bytes: 8 * 1024 * 1024,
  max_retention_bytes: 64 * 1024 * 1024,
})

const KNOWN_KEYS = new Set(Object.keys(DEFAULT_CONFIG))
const MODES = new Set(['auto', 'native'])
const SCOPES = new Set(['turn', 'next-step', 'session', 'ttl'])

function integer(name, value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`dsh-tool-budget: ${name} must be an integer in [${minimum}, ${maximum}] (got ${String(value)})`)
  }
  return value
}

function boolean(name, value) {
  if (typeof value !== 'boolean') throw new TypeError(`dsh-tool-budget: ${name} must be a boolean`)
  return value
}

function stringList(name, value) {
  if (!Array.isArray(value)) throw new TypeError(`dsh-tool-budget: ${name} must be an array of tool names`)
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 200 || /[\u0000-\u001f\u007f]/.test(item)) {
      throw new TypeError(`dsh-tool-budget: ${name} entries must be non-empty printable tool names`)
    }
    if (seen.has(item)) throw new TypeError(`dsh-tool-budget: ${name} contains duplicate tool "${item}"`)
    seen.add(item)
    out.push(item)
  }
  return Object.freeze(out)
}

/**
 * Resolve raw plugin config into a detached frozen object.
 * `result_max_chars_by_tool` merges over the shipped pwsh/bash defaults.
 */
export function resolveConfig(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('dsh-tool-budget: config must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) throw new TypeError(`dsh-tool-budget: unknown config key "${key}"`)
  }
  const raw = { ...DEFAULT_CONFIG, ...input }
  if (!MODES.has(raw.mode)) {
    throw new TypeError(`dsh-tool-budget: mode must be "auto" or "native"`)
  }
  if (!SCOPES.has(raw.promote_scope)) {
    throw new TypeError('dsh-tool-budget: promote_scope must be one of turn, next-step, session, ttl')
  }
  let perToolInput = { ...DEFAULT_CONFIG.result_max_chars_by_tool }
  if (input.result_max_chars_by_tool !== undefined) {
    if (input.result_max_chars_by_tool === null || typeof input.result_max_chars_by_tool !== 'object' || Array.isArray(input.result_max_chars_by_tool)) {
      throw new TypeError('dsh-tool-budget: result_max_chars_by_tool must be a map of tool name to character cap')
    }
    perToolInput = { ...perToolInput, ...input.result_max_chars_by_tool }
  }
  const perTool = {}
  for (const [tool, cap] of Object.entries(perToolInput)) {
    if (tool.length === 0 || tool.length > 200 || /[\u0000-\u001f\u007f]/.test(tool)) {
      throw new TypeError('dsh-tool-budget: result_max_chars_by_tool keys must be printable tool names')
    }
    if (cap === 0) { perTool[tool] = 0; continue }
    if (!Number.isSafeInteger(cap) || cap < 256) {
      throw new TypeError(`dsh-tool-budget: result_max_chars_by_tool.${tool} must be an integer >= 256 or 0`)
    }
    perTool[tool] = cap
  }

  const hours = raw.retention_hours
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 24 * 365 * 10) {
    throw new TypeError('dsh-tool-budget: retention_hours must be a positive finite number of hours (max 87600)')
  }
  const ttl = raw.promote_ttl_minutes
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0 || ttl > 10080) {
    throw new TypeError('dsh-tool-budget: promote_ttl_minutes must be a positive finite number (max 10080)')
  }
  let storageDir = raw.storage_dir
  if (storageDir !== null) {
    if (typeof storageDir !== 'string' || storageDir.length === 0 || storageDir.includes('\u0000')) {
      throw new TypeError('dsh-tool-budget: storage_dir must be null or a non-empty path string')
    }
  }
  const maxSnapshotBytes = integer('max_snapshot_bytes', raw.max_snapshot_bytes, 1024)
  const maxRetentionBytes = integer('max_retention_bytes', raw.max_retention_bytes, maxSnapshotBytes)

  return Object.freeze({
    enabled: boolean('enabled', raw.enabled),
    disclosure_enabled: boolean('disclosure_enabled', raw.disclosure_enabled),
    pruning_enabled: boolean('pruning_enabled', raw.pruning_enabled),
    ptc_preview_chars: raw.ptc_preview_chars === 0 ? 0 : integer('ptc_preview_chars', raw.ptc_preview_chars, 1024),
    compact_ptc_sdk: boolean('compact_ptc_sdk', raw.compact_ptc_sdk),
    retry_malformed_text: boolean('retry_malformed_text', raw.retry_malformed_text),
    mode: raw.mode,
    max_catalog_chars: integer('max_catalog_chars', raw.max_catalog_chars, 64, 200000),
    max_catalog_line_params: integer('max_catalog_line_params', raw.max_catalog_line_params, 0, 256),
    max_promoted_tools: integer('max_promoted_tools', raw.max_promoted_tools, 0, 256),
    promote_scope: raw.promote_scope,
    allow_implicit_describe: boolean('allow_implicit_describe', raw.allow_implicit_describe),
    result_max_chars: integer('result_max_chars', raw.result_max_chars, 256, 10000000),
    result_max_chars_by_tool: Object.freeze(perTool),
    retention_hours: hours,
    log_stats: boolean('log_stats', raw.log_stats),
    resident_tools: stringList('resident_tools', raw.resident_tools),
    always_full_schema_tools: stringList('always_full_schema_tools', raw.always_full_schema_tools),
    priority_tools: stringList('priority_tools', raw.priority_tools),
    max_describe_chars: integer('max_describe_chars', raw.max_describe_chars, 256, 500000),
    promote_ttl_minutes: ttl,
    storage_dir: storageDir,
    max_snapshot_bytes: maxSnapshotBytes,
    max_retention_bytes: maxRetentionBytes,
  })
}
