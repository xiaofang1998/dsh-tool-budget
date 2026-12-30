/**
 * Test-only Cordis plugin. It registers synthetic inherited tools and a mock
 * LLM adapter for the isolated headless runtime. It never contacts a network.
 */
import { writeFileSync } from 'node:fs'

export const name = 'tool-budget-harness'
export const inject = ['llm', 'tools']

const LARGE = 'A'.repeat(20_000)

function resultText(value) {
  return { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, canonical) => [{ type: 'text', text: canonical.summary }] }
}

export function apply(ctx) {
  const report = { requests: [], results: [], failures: [], startedAt: new Date().toISOString() }
  let finished = false

  function fail(message) {
    if (!report.failures.includes(message)) report.failures.push(message)
  }

  function writeReport() {
    const target = process.env.TOOL_BUDGET_HARNESS_OUT
    if (!target) return
    try {
      writeFileSync(target, JSON.stringify(report, null, 2))
    } catch (error) {
      process.stderr.write(`harness: cannot write report: ${String(error)}\n`)
    }
  }

  ctx.tools.register({
    name: 'synthetic_large',
    description: 'Synthetic tool returning a 20000-character text result for pruning tests.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: resultText(),
    execute: async () => ({
      marker: 'CANONICAL_VALUE_KEPT',
      count: LARGE.length,
      summary: LARGE,
    }),
  })
  ctx.tools.register({
    name: 'synthetic_hidden_a',
    description: 'Synthetic hidden tool A, promoted by the scripted model.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: resultText(),
    execute: async () => ({ hidden: 'a', summary: 'hidden-a-result' }),
  })
  ctx.tools.register({
    name: 'synthetic_hidden_b',
    description: 'Synthetic hidden tool B that the scripted model never promotes.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: resultText(),
    execute: async () => ({ hidden: 'b', summary: 'hidden-b-result' }),
  })

  ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'synthetic_large') {
      report.results.push({
        isError: result.isError === true,
        marker: result.value?.marker ?? null,
        count: result.value?.count ?? null,
        valueSummaryLength: result.value?.summary?.length ?? null,
        contentLengths: Array.isArray(result.content) ? result.content.map(block => block?.text?.length ?? -1) : null,
      })
    }
  })

  async function* textChunks(text) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  async function* toolChunks(calls) {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index]
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.args }
      yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.args } }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }

  const adapter = {
    providerInfo: provider => ({ id: provider, name: `Synthetic ${provider}` }),
    providerRetryPolicy: () => undefined,
    resolveModel: async (provider, model) => ({ provider, id: model, name: model }),
    prepareCall: async (provider, model) => ({
      model: { provider, id: model, name: model },
      stream: options => adapter.stream(options),
    }),
    listModels: async () => [],
    stream(options) {
      return (async function* () {
        if (options.purpose !== undefined) {
          yield* textChunks('synthetic auxiliary response')
          return
        }
        const index = report.requests.length
        const tools = (options.tools ?? []).map(tool => tool.name)
        const serialized = JSON.stringify(options.messages ?? [])
        const systemMessages = (options.messages ?? []).filter(message => message?.role === 'system')
        const systemMessage = systemMessages.at(-1)
        const systemText = typeof systemMessage?.content === 'string'
          ? systemMessage.content
          : Array.isArray(systemMessage?.content)
            ? systemMessage.content.map(block => typeof block?.text === 'string' ? block.text : '').join('\n')
            : ''
        const catalogLines = systemText.split('\n').filter(line => /^- [A-Za-z0-9_]/.test(line))
        const entry = {
          index,
          tools,
          hasDisclosurePrompt: serialized.includes('Tool disclosure (dsh-tool-budget)'),
          hasCatalogEntry: serialized.includes('- synthetic_hidden_a('),
          catalogLines,
          restoreMarker: serialized.includes('recover with tool_budget_restore'),
          serializedLength: serialized.length,
        }
        report.requests.push(entry)

        const mode = process.env.TOOL_BUDGET_HARNESS_MODE ?? 'scripted'
        if (mode === 'ptc') {
          if (!(tools.length === 1 && tools[0] === 'run_code')) fail(`PTC request should offer only run_code, got ${JSON.stringify(tools)}`)
          if (entry.hasDisclosurePrompt || entry.hasCatalogEntry) fail('disclosure surfaced in a PTC request')
          if (index === 0) {
            yield* toolChunks([{ id:'ptc_long', name:'run_code', args:JSON.stringify({
              description:'Show long output', code:"inspect(Array.from({length:2000},(_,i)=>'row-'+i+'-example').join('\\n'))"
            }) }])
            return
          }
          const text = options.messages.filter(m=>m.role==='tool').flatMap(m=>m.content).map(b=>b.text).join('\n')
          if (index === 1) {
            const locator = /Full formatted result stored at: (.+?)\. Use read/.exec(text)?.[1]
            if (!locator || text.length > 12500 || text.includes('row-1000-example')) {
              fail('missing bounded PTC preview: ' + text.length + ' chars ' + text.slice(-120))
            } else {
              yield* toolChunks([{id:'ptc_recover',name:'run_code',args:JSON.stringify({
                description:'Read a middle line',code:'const r=await tools.read({file_path:'+JSON.stringify(locator)+',offset:1001,limit:1});inspect(r.lines[0].text)'
              })}])
              return
            }
          }
          if (!text.includes('row-1000-example')) fail('recovering a middle line failed')
          report.results.push({ ptc: true, tools })
          yield* textChunks('PTC_DONE')
          return
        }
        if (index === 0) {
          if (!tools.includes('tool_budget') || !tools.includes('tool_budget_restore')) fail('meta tools missing from first request')
          if (!tools.includes('synthetic_large')) fail('resident synthetic_large missing from first request')
          if (tools.includes('synthetic_hidden_a') || tools.includes('synthetic_hidden_b')) fail('hidden tool declared on first request')
          if (!entry.hasDisclosurePrompt) fail('disclosure catalog section missing from system prompt')
          if (!entry.hasCatalogEntry) fail('catalog does not list synthetic_hidden_a')
          if (entry.catalogLines.some(line => line.startsWith('- web_fetch('))) fail('catalog lists the already-declared web_fetch tool')
          if (entry.catalogLines.some(line => line.startsWith('- read('))) fail('catalog lists the resident read tool')
          yield* toolChunks([{ id: 'call_large', name: 'synthetic_large', args: '{}' }])
          return
        }
        if (index === 1) {
          if (!entry.restoreMarker) fail('pruned result marker with restore pointer missing')
          if (serialized.includes('A'.repeat(5000))) fail('pruned request still carries a long run of original text')
          const match = /snapshot ([0-9a-f]{24}); recover with tool_budget_restore/.exec(serialized)
          entry.snapshotId = match?.[1] ?? null
          if (match === null) {
            fail('snapshot id missing from the pruned tool result')
            yield* textChunks('HARNESS_NO_SNAPSHOT')
            return
          }
          yield* toolChunks([{ id: 'call_restore', name: 'tool_budget_restore', args: JSON.stringify({ id: match[1], offset: 0, limit: 20000 }) }])
          return
        }
        if (index === 2) {
          if (!serialized.includes('A'.repeat(19_000))) fail('restore tool did not return the original text')
          yield* toolChunks([
            { id: 'call_hidden_direct', name: 'synthetic_hidden_a', args: '{}' },
            { id: 'call_promote', name: 'tool_budget', args: JSON.stringify({ action: 'promote', name: 'synthetic_hidden_a', scope: 'next-step' }) },
          ])
          return
        }
        if (index === 3) {
          if (!tools.includes('synthetic_hidden_a')) fail('promoted tool not declared on the next step')
          if (tools.includes('synthetic_hidden_b')) fail('unpromoted tool declared')
          if (entry.catalogLines.some(line => line.startsWith('- synthetic_hidden_a('))) fail('catalog still lists the promoted tool')
          yield* toolChunks([{ id: 'call_hidden', name: 'synthetic_hidden_a', args: '{}' }])
          return
        }
        if (index === 4) {
          if (tools.includes('synthetic_hidden_a')) fail('next-step promotion did not expire')
          if (!serialized.includes('hidden-a-result')) fail('promoted tool did not execute')
          if (!/UNKNOWN|unknown tool|Unknown tool|not found/i.test(serialized)) fail('direct call to the hidden tool did not produce an error result')
          yield* textChunks('HARNESS_DONE')
          return
        }
        yield* textChunks('HARNESS_UNEXPECTED_EXTRA_REQUEST')
      })()
    },
  }

  const provider = process.env.TOOL_BUDGET_HARNESS_PROVIDER ?? 'synthetic-mock'
  try {
    ctx.llm.registerAdapter([provider], adapter)
  } catch (error) {
    fail(`mock adapter registration failed: ${String(error?.message ?? error)}`)
  }

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' && !finished) {
      finished = true
      report.turnEnd = event.data?.reason ?? null
      report.finishedAt = new Date().toISOString()
      writeReport()
    }
  })

  ctx.effect(() => () => {
    if (!finished) writeReport()
  }, 'tool-budget-harness report')
}
