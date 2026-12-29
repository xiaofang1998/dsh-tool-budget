/** Meta tool definitions. All state changes go through the disclosure controller. */
import { charLength, clipChars, renderDescription, sliceChars } from './catalog.js'
import { META_TOOLS } from './prune.js'

const SCOPES = ['turn', 'next-step', 'session', 'ttl']
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200
const LINE_MAX = 160

function textOutput() {
  return {
    schema: { type: 'object', additionalProperties: true, properties: {} },
    render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
  }
}

function matchesQuery(entry, query) {
  const lowered = query.toLowerCase()
  if (entry.name.toLowerCase().includes(lowered)) return true
  if (typeof entry.description === 'string' && entry.description.toLowerCase().includes(lowered)) return true
  const properties = entry.parameters?.properties
  if (properties && typeof properties === 'object') {
    for (const key of Object.keys(properties)) {
      if (key.toLowerCase().includes(lowered)) return true
    }
  }
  return false
}

function toolLine(entry) {
  const schema = entry.parameters ?? {}
  const properties = schema.type === 'object' && schema.properties && typeof schema.properties === 'object'
    ? Object.keys(schema.properties)
    : []
  const params = properties.length === 0 ? '' : `(${properties.slice(0, 6).join(', ')}${properties.length > 6 ? ',...' : ''})`
  const description = typeof entry.description === 'string' ? ' ' + entry.description : ''
  const name = entry.name
  // A full callable name is the point of this listing; clip only the trailing detail.
  const rest = params + description
  const room = LINE_MAX - charLength(name)
  return name + (room <= 0 ? '' : clipChars(rest, room))
}

/** One page of full, callable tool names, optionally filtered by purpose. */
function listPage(controller, { query, offset, limit }) {
  const lowered = typeof query === 'string' && query.trim() !== '' ? query.trim() : null
  const all = controller.hidden().filter(entry => lowered === null || matchesQuery(entry, lowered))
  const pageSize = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), MAX_LIST_LIMIT) : DEFAULT_LIST_LIMIT
  const first = Number.isInteger(offset) ? Math.max(0, offset) : 0
  const safeOffset = Math.min(first, all.length)
  const page = all.slice(safeOffset, safeOffset + pageSize)
  return {
    total: all.length,
    offset: safeOffset,
    limit: pageSize,
    nextOffset: safeOffset + pageSize < all.length ? safeOffset + pageSize : null,
    query: lowered,
    tools: page.map(entry => entry.name),
    lines: page.map(entry => toolLine(entry)),
  }
}

function describePromotions(controller) {
  if (controller.promotions.size === 0) return 'None.'
  return [...controller.promotions.entries()]
    .map(([name, record]) => {
      const until = record.scope === 'ttl' ? ` until ${new Date(record.expiresAt).toISOString()}` : record.scope === 'turn' ? ` turn ${record.turn}` : record.scope === 'next-step' ? ' one step' : ' for this session'
      return `- ${name} (${record.scope}${until})`
    })
    .join('\n')
}

export function createBudgetTool({ config, controller }) {
  return {
    name: 'tool_budget',
    description: 'Inspect and promote hidden tools for this agent. Actions: list or search hidden tools (paged, full names), show one tool schema, promote/demote tools, or read status. Promotions take effect on the next model step; promoted tools with scope "ttl" expire after the configured minutes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'show', 'promote', 'demote', 'status'], description: 'Operation to perform. search filters list by name, purpose, or parameter name.' },
        query: { type: 'string', description: 'list/search filter: substring matched against tool name, description, and parameter names.' },
        offset: { type: 'integer', minimum: 0, description: 'First list/search entry to return. Defaults to 0.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum list/search entries per page. Defaults to 50.' },
        name: { type: 'string', description: 'Tool name for show, promote, or demote.' },
        names: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Several tool names for promote or demote.' },
        scope: { type: 'string', enum: SCOPES, description: 'Promotion lifetime. Defaults to the configured promote_scope.' },
      },
      required: ['action'],
    },
    output: textOutput(),
    execute: async (input) => {
      const action = input?.action
      if (action === 'list' || action === 'search') {
        const page = listPage(controller, { query: input?.query, offset: input?.offset, limit: input?.limit })
        const lines = page.lines.map(line => `- ${line}`)
        const hint = ['action="list"']
        if (page.query !== null) hint.push(`query=${JSON.stringify(page.query)}`)
        hint.push(`offset=${page.nextOffset}`, `limit=${page.limit}`)
        const more = page.nextOffset !== null
          ? `\n${page.total - page.offset - page.tools.length} more: tool_budget(${hint.join(', ')})`
          : ''
        return {
          action,
          query: page.query,
          offset: page.offset,
          limit: page.limit,
          total: page.total,
          nextOffset: page.nextOffset,
          tools: page.tools,
          promoted: [...controller.promotions.keys()],
          summary: `${page.total} hidden tool${page.total === 1 ? '' : 's'}${page.query ? ` matching "${page.query}"` : ''}, entries ${page.offset}-${page.offset + page.tools.length} of ${page.total}:\n${lines.join('\n') || '(none)'}${more}\n\nPromoted tools:\n${describePromotions(controller)}`,
        }
      }
      if (action === 'show') {
        const name = input?.name
        const definition = typeof name === 'string' ? controller.known.get(name) : undefined
        if (definition === undefined) {
          return { action, name: name ?? null, found: false, summary: `Unknown tool "${String(name ?? '')}". Use action "search" with a query, or "list".` }
        }
        const visible = controller.isVisible(name) || META_TOOLS.has(name)
        const schema = renderDescription(JSON.stringify(definition, null, 2), config.max_describe_chars)
        return {
          action, name, found: true, visible,
          definition,
          summary: `${schema.text}\n\nCurrently callable: ${visible ? 'yes' : 'no'}. Promote with tool_budget(action="promote", name="${name}").`,
        }
      }
      if (action === 'promote' || action === 'demote') {
        const names = [...new Set([
          ...(typeof input?.name === 'string' ? [input.name] : []),
          ...(Array.isArray(input?.names) ? input.names.filter(item => typeof item === 'string') : []),
        ])]
        if (names.length === 0) {
          return { action, results: [], summary: 'Provide "name" or "names".' }
        }
        if (action === 'demote') {
          const results = names.map(name => ({ name, ok: controller.demote(name) }))
          const failed = results.filter(result => !result.ok).map(result => result.name)
          return { action, results, summary: `${results.filter(result => result.ok).map(result => result.name).join(', ') || 'Nothing'} demoted.${failed.length > 0 ? ` Not promoted: ${failed.join(', ')}.` : ''}` }
        }
        const scope = input?.scope
        if (scope !== undefined && !SCOPES.includes(scope)) {
          return { action, results: [], summary: `Unknown scope "${String(scope)}". Use one of: ${SCOPES.join(', ')}.` }
        }
        const results = names.map(name => controller.promote(name, scope ?? config.promote_scope))
        const lines = results.map(result => result.ok
          ? `- ${result.name}: ${result.alreadyVisible ? 'already callable' : `promoted (${result.scope})${result.evicted?.length ? `; evicted ${result.evicted.join(', ')}` : ''}`}`
          : `- ${result.name}: not promoted (${result.error})`)
        return {
          action, scope: scope ?? config.promote_scope, results,
          summary: `Promotion (visible on the next model step):\n${lines.join('\n')}`,
        }
      }
      if (action === 'status') {
        return {
          action,
          known: controller.known.size,
          hidden: controller.hidden().map(entry => entry.name),
          promoted: [...controller.promotions.keys()],
          config: {
            max_catalog_chars: config.max_catalog_chars,
            max_promoted_tools: config.max_promoted_tools,
            promote_scope: config.promote_scope,
            result_max_chars: config.result_max_chars,
          },
          summary: `Known tools: ${controller.known.size}. Hidden: ${controller.hidden().length}. Promoted:\n${describePromotions(controller)}`,
        }
      }
      return { action: action ?? null, summary: `Unknown action "${String(action ?? '')}". Use one of: list, search, show, promote, demote, status.` }
    },
  }
}

export function createRestoreTool({ store, config }) {
  return {
    name: 'tool_budget_restore',
    description: 'Recover the original model-visible text of a result pruned by tool_budget. Page through it with the returned nextOffset. Only the agent that produced the snapshot may read it, until retention_hours expires.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Snapshot id printed in the pruning marker.' },
        offset: { type: 'integer', minimum: 0, description: 'First character (Unicode code point) to return. Defaults to 0.' },
        limit: { type: 'integer', minimum: 1, maximum: 20000, description: 'Maximum characters to return. Defaults to 4000.' },
      },
      required: ['id'],
    },
    output: textOutput(),
    execute: async (input, exec) => {
      const agentId = exec?.agent?.id
      if (typeof agentId !== 'string') {
        return { id: String(input?.id ?? ''), summary: 'tool_budget_restore is only available to an Agent call.' }
      }
      const id = typeof input?.id === 'string' ? input.id : ''
      let record
      try {
        record = await store.read(id, { agentId })
      } catch (error) {
        if (error?.code === 'SNAPSHOT_NOT_FOUND' || error?.code === 'SNAPSHOT_INVALID_ID') {
          return { id, summary: 'Snapshot not found for this agent (expired, removed, or belongs to another agent).' }
        }
        if (error?.code === 'SNAPSHOT_EXPIRED') {
          return { id, summary: 'Snapshot has expired.' }
        }
        throw error
      }
      const total = record.chars
      const offset = Math.min(Math.max(Number.isInteger(input?.offset) ? input.offset : 0, 0), total)
      const requested = Number.isInteger(input?.limit) ? input.limit : 4000
      const limit = Math.min(Math.max(requested, 1), 20000)
      const end = Math.min(offset + limit, total)
      const collected = sliceChars(record.text, offset, end)
      const nextOffset = end < total ? end : null
      const done = nextOffset === null
      return {
        id,
        tool: record.tool,
        offset,
        limit,
        nextOffset,
        totalChars: total,
        done,
        chunk: collected,
        summary: `[tool_budget_restore id=${id} tool=${record.tool} chars ${offset}-${end} of ${total}]\n${collected}\n${done ? '[end of snapshot]' : `[more: call tool_budget_restore(id="${id}", offset=${nextOffset})]`}`,
      }
    },
  }
}
