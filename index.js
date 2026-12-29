/**
 * @local/dsh-tool-budget
 * Progressive Native-tool disclosure and immediate text-result pruning for
 * DeepSeek Harness. Uses only public Cordis extension points.
 */
import { resolveConfig } from './src/config.js'
import { charLength } from './src/catalog.js'
import { classifyRoot, createDisclosure } from './src/disclosure.js'
import {
  buildPrunedText, displayedText, hasSpillNotice, pruneEligibility,
  resultCap, withPrunedContent,
} from './src/prune.js'
import { createSnapshotStore, defaultStorageDir } from './src/store.js'
import { createBudgetTool, createRestoreTool } from './src/tools.js'

export const name = 'tool-budget'
export const inject = ['tools', 'systemPrompt']

const SECTION_NAME = 'tool-budget:catalog'
const SECTION_ORDER = 6000

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  const store = createSnapshotStore({
    dir: config.storage_dir ?? defaultStorageDir(),
    retentionHours: config.retention_hours,
    maxSnapshotBytes: config.max_snapshot_bytes,
    maxRetentionBytes: config.max_retention_bytes,
  })
  const states = new Map()
  const restorable = new Set()
  const stats = { pruned: 0, charsIn: 0, charsOut: 0 }
  let disposed = false
  let reconciling = false

  const warn = message => {
    try {
      ctx.logger?.warn?.(`dsh-tool-budget: ${message}`)
    } catch {
      // Logging must never break a model step.
    }
  }

  // Startup cleanup only; a missing directory is created on first write.
  void store.prune().catch(error => warn(`could not prune snapshots: ${String(error?.message ?? error)}`))

  function refreshAll() {
    if (disposed || reconciling) return
    reconciling = true
    try {
      for (const state of states.values()) {
        if (state.disclosure === null) continue
        try {
          state.disclosure.refresh()
        } catch (error) {
          warn(`could not reconcile tools for agent ${String(state.agent.id)}: ${String(error?.message ?? error)}`)
        }
      }
    } finally {
      reconciling = false
    }
  }

  function attach(agent) {
    if (disposed || !agent || typeof agent.id !== 'string') return
    if (!agent.ctx?.tools) return
    if (states.has(agent.id)) return
    if (!config.disclosure_enabled && !config.pruning_enabled) return
    let disclosure = null
    if (config.disclosure_enabled) {
      if (!agent.ctx.systemPrompt?.section) return
      let initial
      try {
        initial = agent.ctx.tools.getAll(agent)
      } catch (error) {
        warn(`root unavailable for agent ${agent.id}: ${String(error?.message ?? error)}`)
        return
      }
      const root = classifyRoot(initial)
      if (root !== 'native') {
        // PTC roots (and unavailable/empty roots) are left completely untouched.
        if (config.mode === 'native') {
          warn(`agent ${agent.id}: root offers "${root}" tools, not Native; tool-budget stays inactive`)
        }
        return
      }
      disclosure = createDisclosure(agent, config)
      disclosure.refresh()
    }
    const disposers = []
    try {
      if (disclosure !== null) {
        disposers.push(agent.ctx.tools.register(createBudgetTool({ config, controller: disclosure })))
        disposers.push(agent.ctx.systemPrompt.section({
          name: SECTION_NAME,
          order: SECTION_ORDER,
          interpolate: false,
          text: context => {
            try {
              const declared = context?.toolStep?.declarations?.map(entry => entry.name)
              return disclosure.catalogText(declared)
            } catch (error) {
              warn(`catalog unavailable for agent ${agent.id}: ${String(error?.message ?? error)}`)
              return ''
            }
          },
        }))
      }
      if (config.pruning_enabled) {
        // Pruning is enabled for this Agent only after its restore entry exists.
        disposers.push(agent.ctx.tools.register(createRestoreTool({ store, config })))
        restorable.add(agent.id)
      }
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* already unwound */ }
      }
      restorable.delete(agent.id)
      disclosure?.dispose()
      warn(`could not attach plugin tools for agent ${agent.id}: ${String(error?.message ?? error)}`)
      return
    }
    states.set(agent.id, { agent, disclosure, disposers })
  }

  function detach(agent) {
    const state = states.get(agent?.id)
    if (state === undefined) return
    states.delete(agent.id)
    restorable.delete(agent.id)
    for (const dispose of state.disposers.reverse()) {
      try { dispose() } catch { /* agent scope may already be unwinding */ }
    }
    state.disclosure?.dispose()
  }

  function exitCodeOf(result) {
    const value = result?.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    const code = typeof value.exitCode === 'number' ? value.exitCode : typeof value.code === 'number' ? value.code : null
    return Number.isInteger(code) ? code : null
  }

  async function postExecute(exec, result, next) {
    const decision = await next()
    if (disposed || !config.pruning_enabled) return decision
    const agentId = exec?.agent?.id
    // Only prune when this Agent owns a live restore entry.
    if (typeof agentId !== 'string' || !restorable.has(agentId)) return decision
    if (!pruneEligibility(exec, result, decision, config)) return decision
    const cap = resultCap(config, exec.name)
    if (!cap) return decision
    const text = displayedText(result, decision)
    if (charLength(text) <= cap) return decision
    if (hasSpillNotice(text)) return decision
    let snapshot
    try {
      snapshot = await store.write({
        agentId,
        sessionId: typeof exec.agent.session?.id === 'string' ? exec.agent.session.id : null,
        tool: exec.name,
        text,
      })
    } catch (error) {
      // No durable original means no pruning: never print an unrestorable marker.
      warn(`kept ${exec.name} result unpruned: ${String(error?.message ?? error)}`)
      return decision
    }
    const plan = buildPrunedText(text, cap, snapshot.id, { exitCode: exitCodeOf(result) })
    if (!plan.changed) return decision
    stats.pruned += 1
    stats.charsIn += charLength(text)
    stats.charsOut += charLength(plan.text)
    if (config.log_stats) {
      try { ctx.logger?.info?.(`dsh-tool-budget: pruned ${exec.name} ${plan.original} -> ${charLength(plan.text)} chars`) } catch { /* ignore */ }
    }
    return withPrunedContent(decision, plan.text)
  }

  ctx.on('agent/created', ({ agent }) => {
    attach(agent)
    return undefined
  }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => {
    detach(agent)
  }, { global: true })
  ctx.on('tools/change', refreshAll, { global: true })
  ctx.on('session/event', (session, event) => {
    const state = states.get(session?.id)
    if (state === undefined || state.disclosure === null) return
    try {
      state.disclosure.onSessionEvent(event)
    } catch (error) {
      warn(`could not apply a promotion boundary: ${String(error?.message ?? error)}`)
    }
  }, { global: true })
  ctx.on('tools/post-execute', postExecute)

  // Agents that already exist when this plugin mounts.
  try {
    for (const agent of ctx.get('agents')?.list?.() ?? []) attach(agent)
  } catch (error) {
    warn(`could not inspect live agents: ${String(error?.message ?? error)}`)
  }

  ctx.effect(() => () => {
    disposed = true
    for (const agent of [...states.values()]) detach(agent.agent)
    if (config.log_stats && stats.pruned > 0) {
      try {
        ctx.logger?.info?.(`dsh-tool-budget: pruned ${stats.pruned} results, ${stats.charsIn} -> ${stats.charsOut} chars`)
      } catch { /* ignore */ }
    }
  }, 'dsh-tool-budget')
}
