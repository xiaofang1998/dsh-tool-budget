/**
 * Per-Agent disclosure state over public tools.restrict/getAll/get.
 * Hides every non-resident inherited tool with a deny list; own scope
 * registrations (including the meta tools) stay exempt by registry design.
 */
import { charLength, clipChars, orderHidden, publicTool, renderCatalog } from './catalog.js'
import { META_TOOLS } from './prune.js'

const SCOPES = new Set(['turn', 'next-step', 'session', 'ttl'])
const RESERVED = 'run_code'

export function createDisclosure(agent, config, options = {}) {
  const now = options.now ?? (() => Date.now())
  const tools = agent.ctx.tools
  const resident = new Set([...config.resident_tools, ...config.always_full_schema_tools])
  const promotions = new Map()
  const known = new Map()
  let lift
  let denyKey
  let applying = false
  let disposed = false
  let turn = 0
  let step = 0

  function restricted(name) {
    return resident.has(name) || META_TOOLS.has(name) || name === RESERVED
  }

  function active(name) {
    const promotion = promotions.get(name)
    if (promotion === undefined) return false
    // Read-only: expiry is committed together with the restriction change in onSessionEvent.
    if (promotion.scope === 'ttl' && promotion.expiresAt <= now()) return false
    return true
  }

  /** Resolve the underlying registration without asking the root to expose it. */
  function registrationOf(name) {
    try {
      if (typeof tools.getRegistration === 'function') {
        return tools.getRegistration(name) ?? tools.getRegistration(name, agent)
      }
    } catch {
      // Fall through to the root lookup.
    }
    try { return tools.get(name, agent) } catch { return undefined }
  }

  /** Drop promotions and cached definitions the provider has withdrawn. */
  function forgetWithdrawn() {
    for (const name of [...promotions.keys()]) {
      if (registrationOf(name) === undefined) {
        promotions.delete(name)
        known.delete(name)
      }
    }
    for (const name of [...known.keys()]) {
      if (!promotions.has(name) && registrationOf(name) === undefined) known.delete(name)
    }
  }

  function apply() {
    // restrict() and its disposer emit tools/change. A re-entrant apply would
    // add a second intersecting restriction while the first is lifted; skip it
    // so the outer call finishes with exactly one active restriction.
    if (applying) return
    applying = true
    try {
      const deny = []
      for (const name of known.keys()) {
        if (!restricted(name) && !active(name)) deny.push(name)
      }
      deny.sort()
      const key = deny.join('\u0000')
      if (key === denyKey) return
      // Lift first so a failed re-application leaves the previous state intact.
      const previous = lift
      lift = undefined
      previous?.()
      denyKey = key
      if (deny.length > 0) {
        try {
          lift = tools.restrict({ deny })
        } catch (error) {
          denyKey = undefined
          throw error
        }
      }
    } finally {
      applying = false
    }
  }

  /** Capture tools visible in this scope. Before any restriction this is the full inherited set. */
  function capture() {
    for (const definition of tools.getAll(agent)) {
      if (definition && typeof definition.name === 'string') {
        known.set(definition.name, publicTool(definition))
      }
    }
  }

  /** Reconcile after any tools.change: a newly offered inherited tool is hidden immediately, and a withdrawn one leaves the cache. */
  function refresh() {
    if (disposed) return
    forgetWithdrawn()
    capture()
    apply()
  }

  /** Whether the root currently declares the tool for this scope. */
  function declaresNow(name) {
    try {
      return tools.getAll(agent).some(definition => definition?.name === name)
    } catch {
      return false
    }
  }

  /** A tool is visible through our restriction, a promotion, or an own/provider inclusion that ignores both. */
  function isVisible(name) {
    // Trust the current root declaration, not our static resident/list membership.
    return declaresNow(name)
  }

  function restorePromotions(previous) {
    promotions.clear()
    for (const [name, record] of previous) promotions.set(name, record)
  }

  /**
   * Promote one tool. The new restriction is applied synchronously and checked
   * against the registry before the call returns.
   */
  function promote(name, scope = config.promote_scope) {
    if (disposed) return { name, ok: false, error: 'disclosure disposed' }
    if (!SCOPES.has(scope)) return { name, ok: false, error: `unknown scope "${scope}"` }
    if (!known.has(name)) {
      const definition = registrationOf(name)
      if (definition) known.set(name, publicTool(definition))
    }
    if (known.has(name) === false) return { name, ok: false, error: 'unknown tool' }
    if (registrationOf(name) === undefined) {
      known.delete(name)
      return { name, ok: false, error: 'tool is not currently offered by this root' }
    }
    if (isVisible(name)) return { name, ok: true, alreadyVisible: true }
    if (config.max_promoted_tools === 0) {
      return { name, ok: false, error: 'promotion is disabled (max_promoted_tools=0)' }
    }
    const previous = new Map(promotions)
    const live = [...promotions.keys()].filter(active)
    const evicted = []
    if (!promotions.has(name) && live.length >= config.max_promoted_tools) {
      for (const old of live.slice(0, live.length - config.max_promoted_tools + 1)) {
        promotions.delete(old)
        evicted.push(old)
      }
    }
    promotions.set(name, {
      scope,
      step,
      turn,
      expiresAt: scope === 'ttl' ? now() + config.promote_ttl_minutes * 60_000 : null,
    })
    try {
      apply()
      if (!declaresNow(name)) {
        restorePromotions(previous)
        try { apply() } catch { /* the registry is already failing */ }
        return { name, ok: false, error: 'tool is not currently offered by this root', evicted }
      }
    } catch (error) {
      restorePromotions(previous)
      try { apply() } catch { /* the registry is already failing */ }
      throw error
    }
    return { name, ok: true, scope, evicted }
  }

  function demote(name) {
    if (!promotions.has(name)) return false
    promotions.delete(name)
    apply()
    return true
  }

  /** Turn/step boundaries expire scoped promotions before the next request is captured. */
  function onSessionEvent(event) {
    if (disposed) return
    let changed = false
    if (event.type === 'turn/start' || event.type === 'step/start' || event.type === 'step/end' || event.type === 'turn/end') {
      const current = now()
      for (const [name, promotion] of promotions) {
        if (promotion.scope === 'ttl' && promotion.expiresAt <= current) {
          promotions.delete(name)
          changed = true
        }
      }
    }
    if (event.type === 'turn/start') {
      turn = event.data?.turn ?? turn + 1
      step = 0
      for (const [name, promotion] of promotions) {
        if ((promotion.scope === 'turn' || promotion.scope === 'next-step') && promotion.turn !== turn) {
          promotions.delete(name)
          changed = true
        }
      }
    } else if (event.type === 'step/start') {
      turn = event.data?.turn ?? turn
      step = event.data?.step ?? step
    } else if (event.type === 'step/end') {
      const endedTurn = event.data?.turn ?? turn
      const ended = event.data?.step ?? step
      for (const [name, promotion] of promotions) {
        if (promotion.scope === 'next-step'
          && (promotion.turn < endedTurn || (promotion.turn === endedTurn && promotion.step < ended))) {
          promotions.delete(name)
          changed = true
        }
      }
    } else if (event.type === 'turn/end') {
      const ended = event.data?.turn ?? turn
      for (const [name, promotion] of promotions) {
        if ((promotion.scope === 'turn' || promotion.scope === 'next-step') && promotion.turn === ended) {
          promotions.delete(name)
          changed = true
        }
      }
    }
    if (changed) apply()
  }

  /** Hidden definitions, honoring the declarations captured for a concrete request when supplied. */
  function hidden(declaredNames) {
    const declared = Array.isArray(declaredNames) && declaredNames.length > 0
      ? new Set(declaredNames)
      : undefined
    let live
    try {
      live = new Set(tools.getAll(agent).map(definition => definition?.name))
    } catch {
      live = new Set()
    }
    const entries = []
    for (const [name, definition] of known) {
      if (META_TOOLS.has(name) || name === RESERVED) continue
      // Own-scope registrations and provider inclusions stay declared despite
      // our deny list; never advertise them as hidden.
      if (live.has(name) && !restricted(name) && !active(name)) continue
      if (declared !== undefined ? declared.has(name) : live.has(name)) continue
      entries.push(definition)
    }
    return orderHidden(entries, config.priority_tools)
  }

  function catalogText(declaredNames) {
    const entries = hidden(declaredNames)
    if (entries.length === 0) return ''
    const header = [
      '## Tool disclosure (dsh-tool-budget)',
      'Hidden tools are listed below. Use tool_budget to search by name or purpose (action="search", query="..."), page through names (action="list", offset, limit), show a schema, or promote a tool so it is callable on the next model step.',
    ].join('\n')
    const footer = config.pruning_enabled
      ? 'Pruned results carry a snapshot id. Recover the original text with tool_budget_restore(id, offset).'
      : ''
    const budget = config.max_catalog_chars
    const fixed = header + (footer === '' ? '' : '\n' + footer)
    const remaining = budget - charLength(fixed) - 1
    let catalog = ''
    if (remaining > 40) {
      catalog = renderCatalog(entries, { ...config, max_catalog_chars: remaining })
    } else if (remaining > 0) {
      catalog = clipChars(`Hidden tools: ${entries.length} (use tool_budget list/search)`, remaining)
    }
    const text = catalog === '' ? fixed : fixed + '\n' + catalog
    return charLength(text) <= budget ? text : clipChars(text, budget)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    lift?.()
    lift = undefined
    promotions.clear()
  }

  return {
    refresh, promote, demote, onSessionEvent, catalogText, hidden, dispose,
    known, promotions,
    isVisible,
    get disposed() { return disposed },
  }
}

/** Root classification from the entries the root actually offers. */
export function classifyRoot(entries) {
  const names = entries.map(entry => entry?.name).filter(name => typeof name === 'string')
  if (names.includes(RESERVED)) return 'ptc'
  return names.length > 0 ? 'native' : 'empty'
}
