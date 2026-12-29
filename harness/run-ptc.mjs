/**
 * PTC-root verification. Same isolated headless harness as harness/run.mjs,
 * but the overlay selects the program-tool root instead of the native root.
 */
import { spawnSync } from 'node:child_process'
import process from 'node:process'

const result = spawnSync(process.execPath, ['harness/run.mjs'], {
  stdio: 'inherit',
  env: { ...process.env, TOOL_BUDGET_SCENARIO: 'ptc' },
  windowsHide: true,
})
process.exitCode = result.status ?? 1
