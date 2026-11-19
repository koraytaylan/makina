/**
 * Live proofs with no real model: a real Claude Code with the person's settings and the deployed
 * plugin (or a disposable copy of it), or a real OpenCode isolated from the person's own, runs
 * the fixture plan while a loopback fake answers as every role. Not part of `bun run test`; run
 * one scenario at a time:
 *   bun scripts/scripted-run.ts <scenario> [fixture root]
 */

import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { blockedFromPane } from "./scripted-run/blockedScenario.ts"
import { planGateCorrected } from "./scripted-run/correctionScenario.ts"
import { deadlockKilled } from "./scripted-run/deadlockScenario.ts"
import { gateFixApplied } from "./scripted-run/gateFixScenario.ts"
import { rejectedWorkResubmitted } from "./scripted-run/noProgressScenario.ts"
import { openCodeRun } from "./scripted-run/openCodeScenario.ts"
import { retryFromPane } from "./scripted-run/retryScenario.ts"
import { brokenHook, refusals, type Scenario } from "./scripted-run/scenarios.ts"
import { backgroundSession, escInAgentView, escInMainChat } from "./scripted-run/stopScenarios.ts"

const SCENARIOS: Record<string, Scenario> = {
  refusals,
  "broken-hook": brokenHook,
  "esc-main": escInMainChat,
  "esc-agent": escInAgentView,
  "background-session": backgroundSession,
  "rejected-work": rejectedWorkResubmitted,
  "retry-task": retryFromPane,
  "blocked-plan": blockedFromPane,
  "gate-fix": gateFixApplied,
  "plan-gate-correction": planGateCorrected,
  deadlock: deadlockKilled,
  "opencode-run": openCodeRun,
}
const DEFAULT_ROOT = join(homedir(), ".cache", "makina-port", "fixture-plan")

const name = process.argv[2] ?? ""
const root = process.argv[3] ?? DEFAULT_ROOT
const scenario: Scenario | undefined = SCENARIOS[name]
if (scenario === undefined) {
  process.stderr.write(`usage: scripted-run <${Object.keys(SCENARIOS).join("|")}> [root]\n`)
  process.exit(2)
}
const failures = await scenario(root)
for (const failure of failures) {
  process.stderr.write(`FAIL ${failure}\n`)
}
if (failures.length > 0) {
  process.stdout.write(`${name}: ${failures.length} failed\n`)
  process.exit(1)
}
process.stdout.write(`${name}: passed\n`)
