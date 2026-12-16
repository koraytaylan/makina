import { expect, spyOn, test } from "bun:test"
import { repairRefusedAdmission } from "../src/pluginAdmissionRepair.ts"
import type { RepairEnd, RunEnding, RunSettlement } from "../src/pluginContract.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import { deliverRunReport } from "../src/pluginRunReport.ts"
import { scratchDirectories } from "./execution.ts"
import { BLOCKER, dependencies, supervisionOf } from "./pluginSelfRepairFixture.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-report-")
const repair: RepairEnd = { kind: "stopped", reason: "credit spent", providerRejected: true }

test.each(["admission", "run", "exception"])(
  "a permanent provider refusal halts %s even when the final report fails",
  async (stage) => {
    const deps = dependencies(await scratch())
    const logs: string[] = []
    deps.log = (text) => {
      logs.push(text)
    }
    deps.api.prompt = () => Promise.reject(new Error("chat unavailable"))
    const lifetime = new PluginLifetime()
    const supervision = supervisionOf(lifetime, () =>
      Promise.reject(new Error("unexpected repair")),
    )
    const repairs = await import("../src/pluginSelfRepair.ts")
    const admission = spyOn(repairs, "repairFailedRun").mockResolvedValue(repair)
    let settlement: RunSettlement = { text: BLOCKER, repair, attempts: undefined }
    if (stage === "exception") {
      settlement = { error: new Error(BLOCKER), repair, attempts: undefined }
    }
    const run = spyOn(repairs, "superviseRun").mockResolvedValue(settlement)
    try {
      let ending: Promise<RunEnding>
      if (stage === "admission") {
        ending = repairRefusedAdmission(deps, BLOCKER, supervision, undefined)
      } else {
        ending = deliverRunReport(deps, Promise.resolve(BLOCKER), supervision, 0)
      }
      expect(await within(ending, "rejected repair")).toBe("halted")
      expect(logs.join("\n")).toContain("chat unavailable")
    } finally {
      run.mockRestore()
      admission.mockRestore()
      lifetime.end()
      await within(lifetime.settled(), "report drain")
    }
  },
)
