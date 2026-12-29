#!/usr/bin/env node
/**
 * Compare two review-bench result files (before/after) and write a markdown
 * table. The numbers come from the provided four-group script; this tool only
 * reads them and never re-measures.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const beforePath = process.argv[2] ?? path.join(root, 'results', 'review-results-before.json')
const afterPath = process.argv[3] ?? path.join(root, 'results', 'review-results-after.json')

function load(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

const before = load(beforePath)
const after = load(afterPath)
const percent = (from, to) => from === 0 ? 'n/a' : `${(((to - from) / from) * 100).toFixed(1)}%`
const rows = ['off', 'disclosure', 'pruning', 'both'].map(group => {
  const b = before.rows.find(row => row.group === group)
  const a = after.rows.find(row => row.group === group)
  return `| ${group} | ${b.requests} → ${a.requests} | ${b.totalChars} → ${a.totalChars} (${percent(b.totalChars, a.totalChars)}) | ${b.longTotalChars} → ${a.longTotalChars} (${percent(b.longTotalChars, a.longTotalChars)}) | ${b.largeOutputChars} → ${a.largeOutputChars} | ${b.restoreAdvertised} → ${a.restoreAdvertised} | ${b.restoreDeclared} → ${a.restoreDeclared} |`
})

const markdown = [
  '# dsh-tool-budget v0.1.1 review benchmark comparison',
  '',
  'Environment: DSH 0.4.0-rc.1 bundled headless host, synthetic mock provider. One 20,000-character result, then the same cold tool called 10 times. The short window ends after 2 calls, the long window after 10. No recovery was requested in these runs.',
  '',
  'Measurement: UTF-16 length of serialized `messages` plus `tools`, including the extra promotion request for disclosure runs. It is not a billing-token measurement. Elapsed times are full-process wall time including startup.',
  '',
  '| Group | Requests before → after | Short-window chars before → after | Long-window chars before → after | Large output chars | Restore advertised | Restore declared |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows,
  '',
  `Original harness before: ${before.originalHarness}; after: ${after.originalHarness}.`,
  '',
  'Interpretation:',
  '',
  '- `off` is unchanged because the plugin is disabled.',
  '- `disclosure` saves schema bytes but adds one promotion request, so its short window is slightly larger. It now registers no restore tool because pruning is off.',
  '- `pruning` shrinks the 20,000-character result to 8,000 and now registers the restore tool it advertises, so its first request is larger by that schema.',
  '- `both` keeps the long-window saving over `off`. The small increase versus v0.1.0 is the new search/list parameters and the catalog hint: about 460 schema characters per request and a longer disclosure header, repeated in history.',
  '- These runs do not request recovery. Restore tool output is therefore absent from the totals; recovery is covered by the harness scenario and unit tests.',
  '',
].join('\n')

mkdirSync(path.join(root, 'results'), { recursive: true })
writeFileSync(path.join(root, 'results', 'benchmarks.md'), markdown)
console.log(markdown)
