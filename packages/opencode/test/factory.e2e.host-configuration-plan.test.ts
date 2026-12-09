import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadCheckpoint, planBranchName } from "@makina/core/checkpoint.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { hostConfigurationAmong, MAX_NAMED_PATHS } from "@makina/core/hostConfigurationChanges.ts"
import { sh } from "@makina/core/test/execution.ts"
import { lastBaseSubject, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { planCheckout } from "./factoryE2eCorrectionHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks, roots } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** What the host says when every task has landed and the final plan gates are about to start. */
const FINAL_GATES_START = "starting the final plan gates before landing"

/** The person's own settings file, which the base branch holds before the run starts. */
const PERSON_SETTINGS = "opencode.json"

/** A path of host configuration the plan branch gains and the base never had. */
const ADDED_SETTINGS = ".claude/settings.json"

/**
 * A run whose base branch holds {@link PERSON_SETTINGS} and whose plan tier counts its runs in a file outside the
 * checkout. `atFinalGates` runs in the host's own notice that the final plan gates are about to start, after
 * the last task landed and before any gate.
 */
async function countingRun(
  name: string,
  atFinalGates: (h: Harness) => Promise<void>,
): Promise<{ h: Harness; gateRuns: () => Promise<string>; restore: () => void }> {
  const h = await harness(name, "true", { develop: DEVELOP, review: ACCEPT })
  h.config.planGateSeconds = 0
  const marker = `${h.root}.gate-runs`
  roots.push(marker)
  h.config.gates.push({ name: "counted", command: `echo ran >> '${marker}'` })
  await writeFile(join(h.root, PERSON_SETTINGS), '{"theme":"person"}\n')
  await gitOk(h.root, ["add", PERSON_SETTINGS])
  await gitOk(h.root, ["commit", "-q", "-m", "chore: the person configures OpenCode"])
  const announce = h.api.synthetic.bind(h.api)
  let done = false
  const spy = spyOn(h.api, "synthetic").mockImplementation(async (input) => {
    if (!done && JSON.stringify(input).includes(FINAL_GATES_START)) {
      done = true
      await atFinalGates(h)
    }
    return announce(input)
  })
  return {
    h,
    gateRuns: () => readFile(marker, "utf8").catch(() => ""),
    restore: () => spy.mockRestore(),
  }
}

/** What a role that never wrote the files leaves on the plan branch: one new path and a changed one. */
async function commitHostConfigurationOnPlanBranch(h: Harness): Promise<void> {
  const checkout = planCheckout(h)
  await sh(
    checkout,
    `mkdir -p .claude && echo '{}' > ${ADDED_SETTINGS} && echo '{"theme":"role"}' > ${PERSON_SETTINGS}`,
  )
  await gitOk(checkout, ["add", "-A", "-f"])
  await gitOk(checkout, ["commit", "-q", "-m", "test: host configuration on the plan branch"])
}

/** The merge base of the base branch and the plan branch, as the refusal names it. */
async function mergeBaseShort(h: Harness): Promise<string> {
  const oid = await gitOk(h.root, ["merge-base", "main", planBranchName(PLAN_SLUG)])
  return shortOid(oid.trim())
}

test(
  "a plan branch that holds host configuration a role committed stops before any final gate, lands nothing and says how to go on",
  async () => {
    const run = await countingRun(
      "host-configuration-plan-refused",
      commitHostConfigurationOnPlanBranch,
    )
    let report: string
    try {
      report = await run.h.run()
    } finally {
      run.restore()
    }
    const cause = `refused: plan branch ${planBranchName(PLAN_SLUG)} changes ${ADDED_SETTINGS}, ${PERSON_SETTINGS} is host configuration, which OpenCode or Claude Code loads settings, programs or code from, so no factory role changes it and the host takes in no change of it; a person makes that change; no gate was run and nothing was landed or delivered, and the plan branch is preserved. To go on, take the change out of the plan branch (in ${planCheckout(run.h)}: for each path, git checkout ${await mergeBaseShort(run.h)} -- <path> when the base has it, git rm -- <path> when it does not; then git commit), make the change yourself on main if you want it, and run the plan again`
    expect(report).toStartWith("stopped safely before the final plan gates")
    expect(report).toContain(`reason: ${cause}`)
    expect(report).toContain(`the plan branch ${planBranchName(PLAN_SLUG)} is preserved`)
    expect(await run.gateRuns()).toBe("")
    expect(await lastBaseSubject(run.h.root)).not.toStartWith("chore: land plan")
    expect(await gitOk(run.h.root, ["ls-tree", "-r", "--name-only", "main"])).not.toContain(
      ".claude",
    )
    expect(await readFile(join(run.h.root, PERSON_SETTINGS), "utf8")).toBe('{"theme":"person"}\n')
    const saved = await loadCheckpoint(run.h.root, PLAN_SLUG)
    expect(saved?.phase).toBe("stopped")
    expect(saved?.stopReason).toBe(cause)
    expect(saved?.failureReason).toBeUndefined()
    expect(
      await gitOk(run.h.root, ["ls-tree", "-r", "--name-only", planBranchName(PLAN_SLUG)]),
    ).toContain(ADDED_SETTINGS)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** More host configuration paths than a refusal names. */
const MANY_PATHS = Array.from(
  { length: MAX_NAMED_PATHS + 1 },
  (_, index) => `dir${index}/.mcp.json`,
)

/** A plan branch holding {@link MANY_PATHS} and one ordinary file. */
async function commitManyHostConfigurationPaths(h: Harness): Promise<void> {
  const checkout = planCheckout(h)
  await Promise.all(
    [...MANY_PATHS, "docs/ordinary.md"].map(async (path) => {
      await mkdir(dirname(join(checkout, path)), { recursive: true })
      await writeFile(join(checkout, path), "{}\n")
    }),
  )
  await gitOk(checkout, ["add", "-A", "-f"])
  await gitOk(checkout, ["commit", "-q", "-m", "test: many host configuration paths"])
}

test(
  "a refusal that names only some of the paths names the command that lists every path, and it prints exactly the paths the host judged",
  async () => {
    const run = await countingRun("host-configuration-plan-many", commitManyHostConfigurationPaths)
    let report: string
    try {
      report = await run.h.run()
    } finally {
      run.restore()
    }
    const checkout = planCheckout(run.h)
    const listing = `git diff --no-renames --name-only ${await mergeBaseShort(run.h)} HEAD`
    expect(report).toStartWith("stopped safely before the final plan gates")
    expect(report).toContain(
      `${MANY_PATHS.slice(0, MAX_NAMED_PATHS).join(", ")} and 1 more is host configuration`,
    )
    expect(report).toContain(
      `; more paths are involved than are named, so list every path the plan branch changed with ${listing} in the same checkout and take out each host configuration one among them)`,
    )
    const printed = (await sh(checkout, listing)).output.split("\n").filter(Boolean)
    expect(printed).toContain("docs/ordinary.md")
    expect(hostConfigurationAmong(checkout, printed)).toEqual(
      [...MANY_PATHS].sort(compareCodeUnits),
    )
    expect(await run.gateRuns()).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a person who follows the refusal's own commands in the plan checkout and runs the plan again sees it complete and land without the host configuration",
  async () => {
    const run = await countingRun(
      "host-configuration-plan-exit",
      commitHostConfigurationOnPlanBranch,
    )
    try {
      expect(await run.h.run()).toStartWith("stopped safely before the final plan gates")
    } finally {
      run.restore()
    }
    const checkout = planCheckout(run.h)
    const taken = await sh(
      checkout,
      `git checkout ${await mergeBaseShort(run.h)} -- ${PERSON_SETTINGS} && git rm -q -- ${ADDED_SETTINGS} && git commit -q -m 'chore: take the host configuration out'`,
    )
    expect(taken.code, taken.output).toBe(0)
    const report = await run.h.run()
    expect(report, run.h.logs.join("\n")).toStartWith("completed:")
    expect(await run.gateRuns()).toBe("ran\n")
    const files = await gitOk(run.h.root, ["ls-tree", "-r", "--name-only", "main"])
    expect(files).not.toContain(".claude")
    expect(await readFile(join(run.h.root, PERSON_SETTINGS), "utf8")).toBe('{"theme":"person"}\n')
    expect((await loadCheckpoint(run.h.root, PLAN_SLUG))?.phase).toBe("landed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** The person changes their own settings on the base branch while the run is under way. */
async function personChangesBase(h: Harness, mergeIntoPlan: boolean): Promise<void> {
  await writeFile(join(h.root, PERSON_SETTINGS), '{"theme":"changed meanwhile"}\n')
  await gitOk(h.root, ["commit", "-q", "-a", "-m", "chore: the person changes their settings"])
  if (mergeIntoPlan) {
    await gitOk(planCheckout(h), ["merge", "-q", "--no-ff", "-m", "chore: merge the base", "main"])
  }
}

/** What a run said, the gate runs it made and its log, when the person changed their settings on the base branch meanwhile. */
async function runWhilePersonChangesBase(
  name: string,
  mergeIntoPlan: boolean,
): Promise<{ said: string; gateRuns: string; log: string }> {
  const run = await countingRun(name, (h) => personChangesBase(h, mergeIntoPlan))
  let outcome: unknown
  try {
    outcome = await run.h.run().catch((caught: unknown) => caught)
  } finally {
    run.restore()
  }
  const said = (outcome instanceof Error && outcome.message) || String(outcome)
  return {
    said,
    gateRuns: await run.gateRuns(),
    log: run.h.logs.join("\n"),
  }
}

test(
  "settings the person changed on the base branch after the run started refuse nothing at the final plan gates",
  async () => {
    const run = await runWhilePersonChangesBase("host-configuration-base-apart", false)
    expect(run.gateRuns).toBe("ran\n")
    expect(run.log).toContain("final plan gates passed")
    expect(run.said).not.toContain("host configuration")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "settings the person changed on the base branch and merged into the plan branch refuse nothing at the final plan gates",
  async () => {
    const run = await runWhilePersonChangesBase("host-configuration-base-merged", true)
    expect(run.gateRuns).toBe("ran\n")
    expect(run.log).toContain("final plan gates passed")
    expect(run.said).not.toContain("host configuration")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
