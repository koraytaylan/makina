/** `/makina-approve <target> --start`: the run of the one plan an approval published starts after its outcome. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { liveApprovals, requestApprovalStop } from "@makina/core/approvalControl.ts"
import {
  APPROVAL_NOT_STARTED_CLAUSE,
  APPROVAL_START_MANY_TEXT,
} from "@makina/core/approvalWording.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { APPROVE_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { INTERRUPTED_BEFORE_START } from "@makina/core/factoryAdmission.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { implementingLine } from "@makina/core/pluginImplementStart.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { CommandSessions } from "./commandSessions.ts"
import {
  COMMAND_STATE_PREFIX,
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  APPROVAL_SLUG,
  eventually,
  reviewedPlanningBranch,
  runCommand,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const FIRST_PLAN = "0002-result-copy"
const SECOND_PLAN = "0003-result-twin"
const BRANCH = `plans/${APPROVAL_SLUG}`

/** The displayed text of every notice the parent conversation was shown, in order. */
function told(api: CommandSessions): string[] {
  return api.notices
    .filter((notice) => notice.sessionID === "parent")
    .map((notice) => String(notice.description))
}

/** Runs `/makina-approve <args>` on a fresh plugin; whether a notice containing `outcome` was shown. */
async function approve(api: CommandSessions, args: string, outcome: string): Promise<boolean> {
  const { commands } = await command(api)
  await runCommand(commands, APPROVE_COMMAND_NAME, {
    text: `/${APPROVE_COMMAND_NAME} ${args}`.trimEnd(),
  })
  return await eventually(() => told(api).some((text) => text.includes(outcome)))
}

test("an approval that landed one plan starts its run after the outcome, as a typed implement does", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new CommandSessions(() => root)
    expect(await approve(api, `${BRANCH} --start`, "squash-merged")).toBe(true)
    expect(await eventually(() => told(api).includes(implementingLine(FIRST_PLAN)))).toBe(true)
    const texts = told(api)
    expect(texts.findIndex((text) => text.includes("squash-merged"))).toBeLessThan(
      texts.indexOf(`Implementing ${FIRST_PLAN}; /${STOP_PLAN_COMMAND_TEXT.name} 2 stops it.`),
    )
    // The start line follows, so the outcome ends at the landing and does not say nothing was started.
    const outcome = texts.find((text) => text.includes("squash-merged")) ?? ""
    expect(outcome).toEndWith("; planning branch retained.")
    expect(outcome).not.toContain("not started")
    expect(api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))).toEqual([])
    // The plan's run is the host's own, and its report arrives as any run's does.
    expect(await api.waitForReportContaining(FIRST_PLAN)).toContain(FIRST_PLAN)
  })
})

test("a failed approval outcome notice still leaves one run and its final report", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new CommandSessions(() => root)
    const deliver = api.synthetic.bind(api)
    let attempts = 0
    api.synthetic = (input) => {
      if (String(input.description).includes("squash-merged")) {
        attempts += 1
        return Promise.reject(new Error("notice delivery unavailable"))
      }
      return deliver(input)
    }
    expect(await approve(api, `${BRANCH} --start`, implementingLine(FIRST_PLAN))).toBe(true)
    expect(await api.waitForReportContaining(FIRST_PLAN)).toContain(FIRST_PLAN)
    expect(attempts).toBe(1)
    expect(told(api).filter((text) => text === implementingLine(FIRST_PLAN))).toHaveLength(1)
  })
})

test("a stop at the last admission notice of --start keeps the approval without starting a role", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new CommandSessions(() => root)
    const deliver = api.synthetic.bind(api)
    api.synthetic = async (input) => {
      if (String(input.description).startsWith("Models: developer")) {
        const [approval] = await liveApprovals(root)
        await requestApprovalStop(root, approval.token)
      }
      return deliver(input)
    }
    expect(await approve(api, `${BRANCH} --start`, INTERRUPTED_BEFORE_START)).toBe(true)
    expect(told(api).some((text) => text.includes("squash-merged"))).toBe(true)
    expect(api.children).toEqual([])
    expect(await loadCheckpoint(root, FIRST_PLAN)).toBeUndefined()
  })
})

test("a bare --start approves every pending batch and starts the run of the one plan they published", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new CommandSessions(() => root)
    expect(await approve(api, "--start", "squash-merged")).toBe(true)
    expect(await eventually(() => told(api).includes(implementingLine(FIRST_PLAN)))).toBe(true)
    expect(await api.waitForReportContaining(FIRST_PLAN)).toContain(FIRST_PLAN)
  })
})

test("an approval without --start lands the plan and starts nothing", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new CommandSessions(() => root)
    expect(await approve(api, BRANCH, "squash-merged")).toBe(true)
    expect(told(api).find((text) => text.includes("squash-merged"))).toEndWith(
      `; planning branch retained${APPROVAL_NOT_STARTED_CLAUSE}`,
    )
    expect(told(api).some((text) => text.startsWith("Implementing"))).toBe(false)
    expect(api.children).toEqual([])
    expect(await Bun.file(join(root, ".makina/factory", FIRST_PLAN, "state.json")).exists()).toBe(
      false,
    )
  })
})

test("an approval that landed several plans names how to start them and starts nothing", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch([APPROVAL_SLUG, "result-twin"])
    const api = new CommandSessions(() => root)
    expect(await approve(api, `${BRANCH} --start`, "squash-merged")).toBe(true)
    const outcome = told(api).find((text) => text.includes("squash-merged")) ?? ""
    expect(outcome).toContain("squash-merged 2 plan(s)")
    expect(outcome).toEndWith(`${APPROVAL_NOT_STARTED_CLAUSE}\n${APPROVAL_START_MANY_TEXT}`)
    expect(told(api).some((text) => text.startsWith("Implementing"))).toBe(false)
    expect(api.children).toEqual([])
    const states = await Promise.all(
      [FIRST_PLAN, SECOND_PLAN].map((slug) =>
        Bun.file(join(root, ".makina/factory", slug, "state.json")).exists(),
      ),
    )
    expect(states).toEqual([false, false])
  })
})

test("an approval that a later batch's refusal ended early starts nothing, though one plan landed", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    // Never reviewed, and listed after the reviewed batch, so the approval lands one and then stops.
    await createPlanningBranch(root, "zz-late", "main", [
      { slug: "result-late", objective: "Not reviewed", dependsOn: [] },
    ])
    const api = new CommandSessions(() => root)
    expect(await approve(api, "--start", "Stopped at plans/zz-late")).toBe(true)
    expect(told(api).some((text) => text.includes("squash-merged 1 plan(s)"))).toBe(true)
    expect(told(api).some((text) => text.startsWith("Implementing"))).toBe(false)
    expect(api.children).toEqual([])
    expect(await Bun.file(join(root, ".makina/factory", FIRST_PLAN, "state.json")).exists()).toBe(
      false,
    )
  })
})

test("an approval that fails lands nothing and starts nothing", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const [record] = await listPlanningRecords(root)
    // A commit the review never saw: the branch is no longer the reviewed one.
    await writeFile(join(record.directory, "docs/plans", FIRST_PLAN, "NOTES.md"), "late edit\n")
    await gitOk(record.directory, ["add", "docs/plans"])
    await gitOk(record.directory, ["commit", "-qm", "docs(plans): edit after review"])
    const base = await revParse(root, "HEAD")
    const api = new CommandSessions(() => root)
    expect(await approve(api, `${BRANCH} --start`, "Makina plan approval failed")).toBe(true)
    expect(told(api).at(-1)).toBe(
      "Makina plan approval failed: planning branch is not independently reviewed at its current commit",
    )
    expect(told(api).some((text) => text.startsWith("Implementing"))).toBe(false)
    expect(await revParse(root, "HEAD")).toBe(base)
    expect(api.children).toEqual([])
  })
})
