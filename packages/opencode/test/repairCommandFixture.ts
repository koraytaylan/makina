/** Shared fixtures of the repair command suites: the role rules repairs must spawn with, and the harness. */
import { expect } from "bun:test"
import type { TaskCardEvent } from "@makina/core/factoryTypes.ts"
import { RepairAgents } from "@makina/core/repairAgent.ts"
import type { ToolCalling } from "@makina/core/types.ts"
import { ACTIONS_PAST_THE_ROLE_SESSION } from "@makina/core/verification.ts"
import { repairHarness } from "./repairHarness.ts"

/** Side effects a repair review architect is denied up front rather than only detected afterwards. */
const REVIEW_DENIED = [
  "edit",
  ...ACTIONS_PAST_THE_ROLE_SESSION,
  "makina_implement",
  "makina_repair",
  "makina_repair_feedback",
  "makina_plan",
  "makina_config",
  "makina_watch",
]

/**
 * What a repair architect is denied: every host action that reaches past its own session, and nested
 * lifecycle runs; makina_repair stays for locked recovery.
 */
const ARCHITECT_DENIED = [
  ...ACTIONS_PAST_THE_ROLE_SESSION,
  "makina_implement",
  "makina_repair_feedback",
  "makina_plan",
  "makina_watch",
]

/** Saved tool outputs, the one tree OpenCode lets a checkout-only role read outside its checkout, and all below it. */
const TOOL_OUTPUT_GLOBS = [
  /\/opencode\/tool-output$/u,
  /\/opencode\/tool-output\/\*$/u,
  /\/opencode\/tool-output\/\*\*$/u,
]

/** The checkout-only rules every repair role ends with, as OpenCode receives them. */
const CHECKOUT_ONLY_RULES = [
  { action: "external_directory", resource: "*", effect: "deny" },
  ...TOOL_OUTPUT_GLOBS.map((glob) => ({
    action: "external_directory",
    resource: expect.stringMatching(glob),
    effect: "allow",
  })),
]

/** The exact rules a repair architect must be created with: allow-all, then each lifecycle denial. */
function architectRules() {
  return [
    { action: "*", resource: "*", effect: "allow" },
    ...ARCHITECT_DENIED.map((action) => ({ action, resource: "*", effect: "deny" })),
    ...CHECKOUT_ONLY_RULES,
  ]
}

/** The exact rules a repair review architect must be created with: allow-all, then each denial. */
function reviewRules() {
  return [
    { action: "*", resource: "*", effect: "allow" },
    ...REVIEW_DENIED.map((action) => ({ action, resource: "*", effect: "deny" })),
    ...CHECKOUT_ONLY_RULES,
  ]
}

const cleanups: Array<() => Promise<void>> = []

/** Close every harness the fixtures opened; each importing test file calls it from its own `afterEach`. */
async function closeRepairFixtures(): Promise<void> {
  await Promise.all(cleanups.splice(0).map((close) => close()))
}

const EXPECTED_ROLE_TURNS = 2
const FAST_RETRIES =
  "[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\ndeveloper_retries = 1\nintegration_review_iterations = 1\n"
const REJECT = JSON.stringify({
  verdict: "REJECT",
  findings: [
    {
      title: "Original refusal remains",
      fix: "Recover the stale baseline",
      note: "validation still refuses",
    },
  ],
})

async function fixture(options: Parameters<typeof repairHarness>[0] = {}) {
  const h = await repairHarness(options)
  cleanups.push(h.close)
  return h
}

/** Repair agents of a direct-calling host (or of `toolCalling`'s), over the fixture's sessions; `onTaskStage` hears the repair's card. */
function hostDrivenRepairs(
  h: Awaited<ReturnType<typeof fixture>>,
  modelExists: (model: string) => Promise<boolean> = () => Promise.resolve(true),
  host: { toolCalling?: ToolCalling; onTaskStage?: (event: TaskCardEvent) => void } = {},
) {
  const api = {
    ...h.api,
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
  }
  return new RepairAgents(
    { api, modelExists, toolCalling: host.toolCalling ?? "direct", onTaskStage: host.onTaskStage },
    {},
  )
}

/** The invoking chat's latest local notice, where a refused repair handoff is reported. */
function lastNotice(h: Awaited<ReturnType<typeof fixture>>): string | undefined {
  return h.synthetic.mock.calls.at(-1)?.[0].description
}

export {
  ARCHITECT_DENIED,
  architectRules,
  closeRepairFixtures,
  EXPECTED_ROLE_TURNS,
  FAST_RETRIES,
  fixture,
  hostDrivenRepairs,
  lastNotice,
  REJECT,
  REVIEW_DENIED,
  reviewRules,
}
