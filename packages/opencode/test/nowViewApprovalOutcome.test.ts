/**
 * The approval of a plan on the Now view: what it says while it runs and how to stop it, why a
 * refused one stays on screen, and what a batch that moved after its review offers instead.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { startApprovalControl } from "@makina/core/approvalControl.ts"
import { APPROVE_COMMAND_NAME, PLAN_COMMAND_NAME } from "@makina/core/commandText.ts"
import { draftsDir } from "@makina/core/drafts.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { dismissOperation, requestNamedStop } from "@makina/core/operationStop.ts"
import { holdPlanningBatch } from "@makina/core/planningHold.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { plansDirPath } from "@makina/core/planPaths.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { CommandSessions } from "./commandSessions.ts"
import { actionsOf, cardsOf, viewWhen } from "./nowViewRepairFixture.ts"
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

const BRANCH = `plans/${APPROVAL_SLUG}`

/** Reads the view as the "approval started" notice reaches the conversation, with the approval under way. */
class WatchedApprovalSessions extends CommandSessions {
  readonly seen = Promise.withResolvers<NowView>()

  override synthetic(input: Record<string, unknown>): Promise<unknown> {
    if (String(input.text).includes("approval started")) {
      return loadNowView(root, { work: undefined }).then((view) => {
        this.seen.resolve(view)
        return super.synthetic(input)
      })
    }
    return super.synthetic(input)
  }
}

function approve(commands: Parameters<typeof runCommand>[0], target: string): Promise<void> {
  return runCommand(commands, APPROVE_COMMAND_NAME, {
    text: `/${APPROVE_COMMAND_NAME} ${target}`,
  })
}

function headlines(view: NowView): string[] {
  return view.blocks.map((block) => block.headline)
}

function approveActions(view: NowView) {
  return actionsOf(view).filter((action) => action.kind === "approve")
}

/** Run `scenario` with the plugin set up over a repository of one plan. */
async function withPlugin(
  api: CommandSessions,
  prepare: () => Promise<void>,
  scenario: (commands: Parameters<typeof runCommand>[0]) => Promise<void>,
): Promise<void> {
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await prepare()
    const { commands, dispose } = await command(api)
    try {
      await scenario(commands)
    } finally {
      await dispose()
    }
  })
}

/** Move the fixture's published plan to the legacy drafts. */
async function legacyDraft(): Promise<void> {
  await mkdir(draftsDir(root), { recursive: true })
  await rename(join(plansDirPath(root), "0001-result"), join(draftsDir(root), "0001-result"))
  await commitAll(root, "chore: draft the plan")
}

test("a refused approval stays on screen with its cause and offers it again, until it lands", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await withPlugin(api, reviewedPlanningBranch, async (commands) => {
    const hold = await holdPlanningBatch(root, BRANCH, "repair")
    await approve(commands, BRANCH)
    const view = await viewWhen(root, (read) => headlines(read).includes("Approval failed"))
    expect(headlines(view)).toEqual(["Approval failed"])
    const [block] = view.blocks
    expect(view.state).toBe("needs you")
    expect(block?.sentence).toBe("Nothing landed. Fix the cause, then approve it again.")
    expect(cardsOf(block)[0]?.cause).toContain("repair")
    expect(approveActions(view)).toEqual([
      expect.objectContaining({ label: "approve again", target: BRANCH, start: true }),
    ])
    const ref = block?.actions.find((action) => action.kind === "dismiss")?.target
    expect(ref).toStartWith("approval-")
    await hold.release()
    await approve(commands, BRANCH)
    const landed = await viewWhen(root, (read) => read.blocks.length === 0)
    expect(landed.blocks).toEqual([])
    expect(await dismissOperation(root, ref ?? "")).toBe("Approval")
  })
})

test("an approval under way says what it does and offers its stop, not another approval", async () => {
  await repository()
  const api = new WatchedApprovalSessions(() => root)
  await withPlugin(api, reviewedPlanningBranch, async (commands) => {
    await approve(commands, BRANCH)
    const view = await api.seen.promise
    expect(headlines(view)).toEqual(["Approving"])
    const [block] = view.blocks
    expect(block?.sentence).toBe("Checking the batch and landing it on the base branch.")
    expect(block?.actions).toEqual([
      expect.objectContaining({ kind: "stop", label: "stop", target: BRANCH }),
    ])
    expect(approveActions(view)).toEqual([])
    await viewWhen(root, (read) => read.blocks.length === 0)
  })
})

test.each([
  ["a planning batch by its branch", BRANCH, BRANCH],
  ["a legacy draft by its reference", "0001-result", "legacy/0001-result"],
])("a stop reaches the approval of %s", async (_, label, argument) => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    const control = await startApprovalControl(root, new AbortController().signal, label)
    const stopped = Promise.withResolvers<void>()
    control.signal.addEventListener("abort", () => stopped.resolve(), { once: true })
    expect(await requestNamedStop(root, argument, "chat")).toBe(`plan approval of ${label}`)
    await within(stopped.promise, "the approval's stop", STEP_WAIT_MS)
    await control.dispose()
  })
})

test("an approval of a legacy draft under way no longer offers to approve it", async () => {
  await repository()
  const api = new WatchedApprovalSessions(() => root)
  await withPlugin(api, legacyDraft, async (commands) => {
    await approve(commands, "legacy/1")
    const view = await api.seen.promise
    expect(headlines(view)).toEqual(["Approving"])
    expect(view.blocks[0]?.sentence).toBe("Proving the plan before it lands.")
    expect(approveActions(view)).toEqual([])
    await viewWhen(root, (read) => read.blocks.length === 0)
  })
})

test("a batch that moved after its review offers to review it, not to approve it", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const [record] = await listPlanningRecords(root)
    const directory = record?.directory ?? ""
    await writeFile(join(directory, "note.md"), "moved\n")
    await gitOk(directory, ["add", "note.md"])
    await gitOk(directory, ["commit", "-qm", "docs: move the branch"])
    const view = await loadNowView(root, { work: undefined })
    expect(headlines(view)).toEqual(["Changed since its review"])
    expect(view.state).toBe("needs you")
    expect(approveActions(view)).toEqual([])
    expect(actionsOf(view)).toContainEqual(
      expect.objectContaining({ kind: "repair", label: "review it" }),
    )
  })
})

test("a plan command has its planning on screen before the chat discovers anything", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await withPlugin(
    api,
    () => Promise.resolve(),
    async (commands) => {
      await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} Build math` })
      expect(await eventually(() => api.parentPrompts.length > 0)).toBe(true)
      const view = await viewWhen(root, (read) => read.blocks.length > 0)
      expect(headlines(view)).toEqual(["Planning · waiting for this chat"])
      expect(view.blocks[0]?.sentence).toStartWith("This chat starts the discovery next.")
    },
  )
})
