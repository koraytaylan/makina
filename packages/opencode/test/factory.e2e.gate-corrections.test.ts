import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { runGates } from "@makina/core/gates.ts"
import { noop } from "@makina/core/noop.ts"
import { acceptanceChecks } from "@makina/core/planChecks.ts"
import { GATE_CORRECTION_LEAD } from "@makina/core/prompts.ts"
import { completeReport, failedReport } from "@makina/core/test/developerReport.ts"
import { BLOCKED, consultations } from "./factoryE2eConsultation.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MATHMOD_TS,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, devWork } from "./factoryE2eScripts.ts"
import { interruptedByKillSwitch } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

test(
  "gate failure: output returned to the live developer session, which corrects it in place",
  async () => {
    let correctionCheckout = ""
    const h = await harness("gatefail", "bun run checks/verify-mathmod.ts && test -f .gate-magic", {
      develop: async ({ prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          await writeFile(join(correctionCheckout, ".gate-magic"), "ok")
          return completeReport("Added the gate marker the failed check required.")
        }
        correctionCheckout = checkoutOf(prompt)
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    const report = await h.run()

    expect(report).toStartWith("completed:")
    const correction = h.api.prompts.find((text) => text.includes(GATE_CORRECTION_LEAD))
    expect(correction).toContain("gate 'unit'")
    expect(correction).toContain("exit 1")
    expect(correction).toContain("all=true")
    // The correction continues the same conversation: no fresh developer and no spent retry.
    const developers = h.api.created.filter(
      (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
    )
    expect(developers).toHaveLength(1)
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.gateCorrections).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(h.logs).toContainEqual(
      expect.stringContaining("returning them to the live developer session (correction 1/3)"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a shared task-scoped gate the task breaks, which passes on its base, is charged and corrected in place",
  async () => {
    let checkout = ""
    const h = await harness("plan-wide-charged", "bun run checks/verify-mathmod.ts", {
      develop: async ({ task, prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          await writeFile(join(checkout, "src", "mathmod.ts"), MATHMOD_TS)
          return completeReport("Removed the marker the shared check reported.")
        }
        const reply = await devWork(prompt)
        if (task !== "0101-add-math-functions") {
          return reply
        }
        checkout = checkoutOf(prompt)
        // A marker the task's own proof ignores but the shared gate refuses.
        await writeFile(join(checkout, "src", "mathmod.ts"), `${MATHMOD_TS}// FIXME\n`)
        return reply
      },
      review: ACCEPT,
    })
    // The base has no source tree, so the gate passes there and the task's failure is its own.
    h.config.gates.push({ name: "no-fixme", command: "! grep -rq FIXME src", scope: "task" })
    expect(await h.run()).toStartWith("completed:")
    const correction = h.api.prompts.find((text) => text.includes(GATE_CORRECTION_LEAD))
    expect(correction).toContain("gate 'no-fixme'")
    expect(correction).not.toContain("Pre-existing failure")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.tasks["add-math-functions"]?.gateCorrections).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the host gate sweep reuses the developer's own passing sweep of the identical checkout",
  async () => {
    const developerSweeps: boolean[] = []
    const h = await harness("developer-proof-reuse", "bun run checks/verify-mathmod.ts", {
      develop: async ({ task, prompt }) => {
        const reply = await devWork(prompt)
        const owned = h.plan.tasks.find((candidate) => task.endsWith(candidate.id))
        if (owned) {
          // What makina_verify all=true runs for the developer: the same checked sweep.
          const results = await runGates(
            acceptanceChecks(owned, h.config),
            checkoutOf(prompt),
            noop,
            {
              rejectCheckoutChanges: true,
            },
          )
          developerSweeps.push(results.every((result) => result.passed))
        }
        return reply
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(developerSweeps.length).toBeGreaterThan(0)
    expect(developerSweeps.every(Boolean)).toBe(true)
    expect(h.logs).toContainEqual(
      expect.stringContaining("gate 'unit': reused host proof for identical inputs"),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "exhausted gate corrections fall back to a fresh developer with the failure briefing",
  async () => {
    const h = await harness(
      "gatefail-fresh",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: async ({ prompt }) => {
          if (prompt.includes("The prior attempt did not pass")) {
            await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
            return devWork(prompt)
          }
          return devWork(prompt)
        },
        review: ACCEPT,
      },
    )
    h.config.gateCorrections = 0
    expect(await h.run()).toStartWith("completed:")
    const briefing = h.api.prompts.find((text) => text.includes("The prior attempt did not pass"))
    expect(briefing).toContain("gate 'unit'")
    // The feedback packet still names the worktree: the conversation works there.
    expect(briefing).toContain(".makina/factory/0001-add-math-module/wt/")
    expect(briefing).toContain("Host verification exposed an unresolved defect")
    expect(h.api.prompts.some((text) => text.includes(GATE_CORRECTION_LEAD))).toBe(false)
    expect(
      h.api.created.filter(
        (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
      ),
    ).toHaveLength(2)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop that interrupts a gate correction turn spends none of the task's gate corrections",
  async () => {
    const h = await harness(
      "gatefail-stopped",
      "bun run checks/verify-mathmod.ts && test -f .gate-magic",
      {
        develop: ({ prompt }) => {
          if (prompt.includes(GATE_CORRECTION_LEAD)) {
            return interruptedByKillSwitch(h.root)
          }
          return devWork(prompt)
        },
        review: ACCEPT,
      },
    )
    expect(await h.run()).toStartWith("stopped safely:")
    const task = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks["add-math-functions"]
    expect(task?.gateCorrections ?? 0).toBe(0)
    expect(task?.developerFailureCount ?? 0).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** The gate every scenario below fails until its developer adds the marker a correction asks for. */
const MARKER_GATE = "bun run checks/verify-mathmod.ts && test -f .gate-magic"

/** The first task's checkpoint, as the run last saved it. */
async function savedTask(root: string) {
  return (await loadCheckpoint(root, "0001-add-math-module"))?.tasks["add-math-functions"]
}

/** The developer sessions the first task was given. */
function developersOf(created: readonly { title?: unknown }[]): number {
  return created.filter(
    (entry) => String(entry.title).split(" · ")[0] === "Developer: 0101-add-math-functions",
  ).length
}

test(
  "a session lost during a gate correction turn restarts the implementation in a fresh session, on the session budget alone",
  async () => {
    let lost = false
    const h = await harness("gatefail-lost", MARKER_GATE, {
      develop: async ({ prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          if (!lost) {
            lost = true
            throw new Error("Session.NotFoundError: developer deleted")
          }
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    // The fresh developer's gates fail as before, which is no repeat: no correction had been judged.
    expect(h.logs.join("\n")).not.toContain("Repeated identical gate failure")
    expect(developersOf(h.api.created)).toBe(2)
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Architect:"))).toBe(false)
    const task = await savedTask(h.root)
    expect(task?.transientRetries).toBe(1)
    expect(task?.gateCorrections).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.developerFailures ?? []).toHaveLength(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a run resumed after a stop in a gate correction turn corrects the same gate failure in place, with no escalation",
  async () => {
    let stopped = false
    const h = await harness("gatefail-resumed", MARKER_GATE, {
      develop: async ({ prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          if (!stopped) {
            stopped = true
            return interruptedByKillSwitch(h.root)
          }
          await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("stopped safely:")
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(h.logs.join("\n")).not.toContain("Repeated identical gate failure")
    expect(h.api.created.some((entry) => String(entry.title).startsWith("Architect:"))).toBe(false)
    const task = await savedTask(h.root)
    expect(task?.gateCorrections).toBe(1)
    expect(task?.architectTakenOver ?? false).toBe(false)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(task?.developerFailures ?? []).toHaveLength(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop in the consultation on a gate correction that reported FAILED keeps the correction counted, and the resumed run sends no second one",
  async () => {
    let stopped = false
    const h = await harness("gatefail-consult-stopped", MARKER_GATE, {
      develop: ({ prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          return failedReport("The marker cannot be added", ["Ran the gate"], ["test -f exits 1"])
        }
        return devWork(prompt)
      },
      architect: () => {
        if (!stopped) {
          stopped = true
          return interruptedByKillSwitch(h.root)
        }
        return BLOCKED
      },
      takeover: async ({ prompt }) => {
        await writeFile(join(checkoutOf(prompt), ".gate-magic"), "ok")
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("stopped safely:")
    // The correction's FAILED report was judged before the consultation the stop ended.
    expect((await savedTask(h.root))?.gateCorrections).toBe(1)
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(h.api.prompts.filter((text) => text.includes(GATE_CORRECTION_LEAD))).toHaveLength(1)
    expect(consultations(h)).toHaveLength(1)
    // The same failure after that corrective pass is a repeat, which goes to the architect.
    const task = await savedTask(h.root)
    expect(task?.developerFailures?.at(-1)).toMatchObject({
      stage: "gate",
      evidence: expect.stringContaining("Repeated identical gate failure after a corrective pass"),
    })
    expect(task?.gateCorrections).toBe(1)
    expect(task?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
