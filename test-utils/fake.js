/** In-memory stand-in for the public tools registry surface used by the controller. */
export function fakeTools(initial) {
  const inherited = new Map(initial.map(definition => [definition.name, definition]))
  const own = new Map()
  let restriction = null
  const api = {
    inherited,
    own,
    restrictions: [],
    /** Optional hook that fires after a public registry mutation, like tools/change. */
    emits: null,
    add(definition) {
      inherited.set(definition.name, definition)
      api.emits?.()
    },
    remove(name) {
      inherited.delete(name)
      api.emits?.()
    },
    getAll(scope) {
      assertScope(scope)
      const visible = []
      for (const [name, definition] of inherited) {
        if (own.has(name)) continue
        if (restriction !== null && restriction.deny.has(name)) continue
        visible.push(definition)
      }
      for (const definition of own.values()) visible.push(definition)
      return visible
    },
    get(name, scope) {
      assertScope(scope)
      if (own.has(name)) return own.get(name)
      if (restriction !== null && restriction.deny.has(name)) return undefined
      return inherited.get(name)
    },
    /** Underlying registration: like the public lookup that ignores root exposure and masks. */
    getRegistration(name, scope) {
      if (scope !== undefined) assertScope(scope)
      if (own.has(name)) return own.get(name)
      return inherited.get(name)
    },
    restrict(filter) {
      if (!filter?.deny && !filter?.allow) throw new Error('tools.restrict({}) is a no-op')
      const names = [...filter?.deny ?? [], ...filter?.allow ?? []]
      if (names.includes('run_code')) throw new Error('restrict cannot name run_code')
      const record = { deny: new Set(filter.deny ?? []), allow: filter.allow === undefined ? null : new Set(filter.allow) }
      restriction = record
      api.restrictions.push(record)
      api.emits?.()
      return () => {
        if (restriction === record) restriction = null
      }
    },
    register(definition) {
      own.set(definition.name, definition)
      api.emits?.()
      return () => {
        if (own.get(definition.name) === definition) own.delete(definition.name)
      }
    },
    get restriction() {
      return restriction
    },
  }
  return api
}

function assertScope(scope) {
  if (!scope || typeof scope !== 'object') throw new Error('scope is required in the simulation')
}

export function fakeAgent(tools, id = 'agent-a') {
  return {
    id,
    session: { id },
    ctx: { tools, systemPrompt: {} },
  }
}
