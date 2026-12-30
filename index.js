import { compactAssembly, installStreamGuard, previewProgram } from './src/ptc.js'
/**
 * @local/dsh-tool-budget
 * Progressive Native-tool disclosure and immediate text-result pruning for
 * DeepSeek Harness. Uses only public Cordis extension points.
 */
import { resolveConfig } from './src/config.js'
import { charLength } from './src/catalog.js'
import { classifyRoot, createDisclosure } from './src/disclosure.js'
import {
  META_TOOLS, buildPrunedText, displayedText, hasSpillNotice, pruneEligibility,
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
  const stats = { pruned: 0, charsIn: 0, charsOut: 0 }
  let disposed = false
  let reconciling = false
  let pending = false

  const warn = message => {
    try {
      ctx.logger?.warn?.(`dsh-tool-budget: ${message}`)
    } catch {
      // Logging must never break a model step.
    }
  }

  const readablePrograms = new WeakSet()
  if (config.mode === 'auto') {
    ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const result = config.disclosure_enabled && config.compact_ptc_sdk
        ? await compactAssembly(assembly, context, next) : await next()
      const agent = context?.toolStep?.agent
      if (agent) {
        readablePrograms.delete(agent)
        if (result?.sections?.some(s => s.name === 'tools:sdk' && /^tools\.read: \(args: /m.test(s.text))) {
          readablePrograms.add(agent)
        }
      }
      return result
    }, { global: true })
  }
  if (config.retry_malformed_text) installStreamGuard(ctx, warn)

  // Startup cleanup only; a missing directory is created on first write.
  void store.prune().catch(error => warn(`could not prune snapshots: ${String(error?.message ?? error)}`))

  // An Agent can outlive several root registries. Only the mount owns effects.
  function unmount(state) {
    const mount = state.mount
    if (!mount) return
    state.mount = null
    for (const dispose of mount.disposers.reverse()) {
      try { dispose() } catch { /* scope already unwinding */ }
    }
    try { mount.disclosure?.dispose() } catch (error) {
      warn(`could not lift restriction for agent ${state.agent.id}: ${String(error?.message ?? error)}`)
    }
  }

  function bridgesVisible(entries) {
    return (!config.disclosure_enabled || entries.some(t => t.name === 'tool_budget'))
      && (!config.pruning_enabled || entries.some(t => t.name === 'tool_budget_restore'))
  }

  function mount(state) {
    const { agent } = state
    if (config.disclosure_enabled && !agent.ctx.systemPrompt?.section) return
    const disclosure = config.disclosure_enabled ? createDisclosure(agent, config) : null
    const disposers = []
    state.mount = { disclosure, disposers }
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
      }
      // A preset allow-list can hide even our own registrations. Never hide
      // tools or prune output unless the corresponding bridge can be called.
      if (!bridgesVisible(agent.ctx.tools.getAll(agent))) {
        unmount(state)
        return
      }
      disclosure?.refresh()
    } catch (error) {
      unmount(state)
      throw error
    }
  }

  function reconcile(state) {
    const { agent } = state
    const tools = agent.ctx?.tools
    if (!tools) return unmount(state)
    const entries = tools.getAll(agent)
    let root = classifyRoot(entries.filter(t => !META_TOOLS.has(t?.name)))
    const disclosure = state.mount?.disclosure
    // A Native registry containing only hidden tools looks empty through
    // our own restriction. Check registrations before tearing it down.
    if (root === 'empty' && disclosure && bridgesVisible(entries)) {
      for (const name of disclosure.known.keys()) {
        if (!META_TOOLS.has(name) && (tools.getRegistration?.(name) ?? tools.getRegistration?.(name, agent))) {
          root = 'native'
          break
        }
      }
    }
    if (root !== 'native') {
      if (config.mode === 'native' && state.root !== root) {
        warn(`agent ${agent.id}: root offers "${root}" tools, not Native; tool-budget stays inactive`)
      }
      state.root = root
      return unmount(state)
    }
    state.root = root
    if (state.mount && !bridgesVisible(entries)) unmount(state)
    if (!state.mount) mount(state)
    else disclosure?.refresh()
  }

  function refreshAll() {
    if (disposed) return
    if (reconciling) {
      pending = true
      return
    }
    reconciling = true
    try {
      // Registration and restriction changes emit tools/change synchronously.
      // Coalesce them into one additional pass, even on a rejected mount.
      for (let pass = 0; pass < 2; pass++) {
        pending = false
        for (const state of states.values()) {
          try {
            reconcile(state)
          } catch (error) {
            unmount(state)
            warn(`could not reconcile tools for agent ${state.agent.id}: ${String(error?.message ?? error)}`)
          }
        }
        if (!pending) break
      }
    } finally {
      reconciling = false
    }
  }

  function attach(agent) {
    if (disposed || !agent || typeof agent.id !== 'string') return
    if (!config.disclosure_enabled && !config.pruning_enabled) return
    const previous = states.get(agent.id)
    if (previous?.agent === agent) return
    if (previous) detach(previous.agent)
    states.set(agent.id, { agent, mount: null })
    refreshAll()
  }

  function detach(agent) {
    const state = states.get(agent?.id)
    if (!state || state.agent !== agent) return
    states.delete(agent.id)
    unmount(state)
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
    if (exec?.name === 'run_code' && readablePrograms.has(exec.agent)) {
      return previewProgram(ctx, exec, result, decision, config.ptc_preview_chars, warn)
    }
    const agentId = exec?.agent?.id
    // Only prune when this Agent owns a live restore entry.
    const state = states.get(agentId)
    const active = state?.mount
    if (!active || state.agent !== exec.agent) return decision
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
    if (state.mount !== active) return decision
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
    if (event.type === 'agent-preset/selected') refreshAll()
    const disclosure = states.get(session?.id)?.mount?.disclosure
    if (!disclosure) return
    try {
      disclosure.onSessionEvent(event)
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
