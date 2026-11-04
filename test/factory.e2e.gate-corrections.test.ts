import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { acceptanceChecks } from "../src/planChecks.ts"
import { GATE_CORRECTION_LEAD } from "../src/prompts.ts"
import { completeReport } from "./developerReport.ts"
import {
  BASE_GATE_TIMEOUT_MS,
  FACTORY_TEST_TIMEOUT_MS,
  MATHMOD_TS,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"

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
      integration: ACCEPT,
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
  "a plan-wide gate the task breaks, which passes on its base, is charged and corrected in place",
  async () => {
    let checkout = ""
    const h = await harness("plan-wide-charged", "bun run checks/verify-mathmod.ts", {
      develop: async ({ task, prompt }) => {
        if (prompt.includes(GATE_CORRECTION_LEAD)) {
          await writeFile(join(checkout, "src", "mathmod.ts"), MATHMOD_TS)
          return completeReport("Removed the marker the plan-wide check reported.")
        }
        const reply = await devWork(prompt)
        if (task !== "0101-add-math-functions") {
          return reply
        }
        checkout = checkoutOf(prompt)
        // A marker the task's own proof ignores but the plan-wide gate refuses.
        await writeFile(join(checkout, "src", "mathmod.ts"), `${MATHMOD_TS}// FIXME\n`)
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    // The base has no source tree, so the gate passes there and the task's failure is its own.
    h.config.gates.push({ name: "no-fixme", command: "! grep -rq FIXME src" })
    expect(await h.run()).toStartWith("completed:")
    const correction = h.api.prompts.find((text) => text.includes(GATE_CORRECTION_LEAD))
    expect(correction).toContain("gate 'no-fixme'")
    expect(correction).not.toContain("Pre-existing failure")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    expect(checkpoint?.tasks["add-math-functions"]?.gateCorrections).toBe(1)
    // The base verdict that charged the failure is remembered for later sweeps.
    expect(Object.values(checkpoint?.baselineGates ?? {})).toContain(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a base run that times out proves nothing, so the task's plan-wide failure stays charged",
  async () => {
    const h = await harness("base-timeout", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      takeover: DEVELOP,
      review: ACCEPT,
      integration: ACCEPT,
    })
    // Fails wherever the task's source exists; on the base it only outlasts its deadline.
    h.config.gates.push({
      name: "red-or-slow",
      command: "if [ -d src ]; then exit 1; fi; sleep 5",
      timeoutMs: BASE_GATE_TIMEOUT_MS,
    })
    h.config.gateCorrections = 1
    h.config.developerRetries = 0
    expect(await h.run()).not.toStartWith("completed:")
    // The base was really run, in its disposable checkout, and only outlasted its deadline.
    expect(
      h.logs.some(
        (line) => line.includes("gate 'red-or-slow': started in") && line.includes("/baseline"),
      ),
    ).toBe(true)
    expect(h.logs.some((line) => line.includes("also fails on base"))).toBe(false)
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    // An inconclusive base verdict is never remembered for later tasks either.
    expect(Object.keys(checkpoint?.baselineGates ?? {})).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the host gate sweep reuses the developer's own passing sweep of the identical checkout",
  async () => {
    const h = await harness("developer-proof-reuse", "bun run checks/verify-mathmod.ts", {
      develop: async ({ task, prompt }) => {
        const reply = await devWork(prompt)
        const owned = h.plan.tasks.find((candidate) => task.endsWith(candidate.id))
        if (owned) {
          // What makina_verify all=true runs for the developer: the same checked sweep.
          const results = await runGates(
            acceptanceChecks(h.plan, owned, h.config),
            checkoutOf(prompt),
            noop,
            {
              rejectCheckoutChanges: true,
            },
          )
          expect(results.every((result) => result.passed)).toBe(true)
        }
        return reply
      },
      review: ACCEPT,
      integration: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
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
        integration: ACCEPT,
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
