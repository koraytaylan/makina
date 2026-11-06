/** Shared fixtures of the repair command suites: the role rules repairs must spawn with, the harness and coordinator finish probes. */
import { expect } from "bun:test"
import { repairHarness } from "./repairHarness.ts"

/** Side effects a repair review architect is denied up front rather than only detected afterwards. */
const REVIEW_DENIED = [
  "edit",
  "subagent",
  "makina_implement",
  "makina_repair",
  "makina_repair_feedback",
  "makina_task",
  "makina_plan",
  "makina_config",
]

/** Nested lifecycle runs a repair architect is denied; makina_repair stays for locked recovery. */
const ARCHITECT_DENIED = [
  "makina_task",
  "makina_implement",
  "makina_repair_feedback",
  "makina_plan",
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

const EXPECTED_ROLE_TURNS = 3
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

/** The invoking chat's latest local notice, where a refused repair handoff is reported. */
function lastNotice(h: Awaited<ReturnType<typeof fixture>>): string | undefined {
  return h.synthetic.mock.calls.at(-1)?.[0].description
}

/** The orchestrator loop's own coordinator finish; after it fails, run cleanup retries it once. */
const LOOP_FINISH = 1
const RETRIED_FINISH = 2
const ADMISSION_CLEANUP_FINISH = 1

/** Reject exactly the given (1-based) coordinator interrupts, as a transient host failure would. */
function failCoordinatorInterrupt(
  h: Awaited<ReturnType<typeof fixture>>,
  ...failing: number[]
): void {
  let calls = 0
  h.interrupt.mockImplementation((input) => {
    if (input.sessionID !== "repair-child") {
      return Promise.resolve()
    }
    calls += 1
    if (!failing.includes(calls)) {
      return Promise.resolve()
    }
    return Promise.reject(new Error("host interrupt rejected"))
  })
}

function coordinatorFinishes(h: Awaited<ReturnType<typeof fixture>>): number {
  return h.interrupt.mock.calls.filter(([input]) => input.sessionID === "repair-child").length
}

export {
  ADMISSION_CLEANUP_FINISH,
  ARCHITECT_DENIED,
  architectRules,
  closeRepairFixtures,
  coordinatorFinishes,
  EXPECTED_ROLE_TURNS,
  FAST_RETRIES,
  failCoordinatorInterrupt,
  fixture,
  LOOP_FINISH,
  lastNotice,
  REJECT,
  RETRIED_FINISH,
  REVIEW_DENIED,
  reviewRules,
}
