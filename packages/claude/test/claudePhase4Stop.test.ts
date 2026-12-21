import { expect, test } from "bun:test"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  approvalStopPath,
  liveApprovals,
  startApprovalControl,
} from "@makina/core/approvalControl.ts"
import { stopRequestPath } from "@makina/core/checkpoint.ts"
import {
  CONFIRM_FLAG,
  STOP_COMMAND_NAME,
  STOP_PLAN_ARGUMENT_HINT,
  STOP_PLAN_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { repositoryRoot } from "@makina/core/gitRepository.ts"
import { startOperation } from "@makina/core/operation.ts"
import { readOperations } from "@makina/core/operationRecords.ts"
import { repositoryIdentity } from "@makina/core/stateHome.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { commandLabel } from "../src/commandCatalog.ts"
import { NOTHING_LIVE_TEXT } from "../src/commands.ts"
import {
  captureMod,
  command,
  commandRunHandler,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  reasonOf,
  repository,
  type TurnStartHandler,
  textOf,
} from "./claudeBridgeHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-phase4-stop-")

/** The usage line /makina-stop-plan prints without a plan. */
const STOP_PLAN_USAGE = `Usage: /${STOP_PLAN_COMMAND_TEXT.name} ${STOP_PLAN_ARGUMENT_HINT}`
/** The failed-target line /makina-stop prints when the run listing cannot be read. */
const UNREADABLE_RUNS_LINE = "stop failed for Makina runs: state unreadable"

/** Makes the run state listing fail: a file where the factory state directory belongs gives ENOTDIR. */
async function unreadableRunState(root: string): Promise<void> {
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", "factory"), "not a directory\n")
}

test(`/${STOP_COMMAND_NAME} with nothing live is refused as nothing-to-stop, with or without ${CONFIRM_FLAG}`, async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-empty-", async () => {
    const [plain, confirmed] = await Promise.all([
      command(root, STOP_COMMAND_NAME),
      command(root, STOP_COMMAND_NAME, CONFIRM_FLAG),
    ])
    for (const refused of [plain, confirmed]) {
      expect(reasonOf(refused)).toBe("nothing-to-stop")
      expect(refused.ok === false && refused.message).toBe(NOTHING_LIVE_TEXT)
    }
  })
})

test(`a confirmed /${STOP_COMMAND_NAME} whose every marker fails is refused with the failure text`, async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  await withStateHome("phase4-stop-failed-", async () => {
    const refused = await command(root, STOP_COMMAND_NAME, CONFIRM_FLAG)
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain(UNREADABLE_RUNS_LINE)
    expect(refused.ok === false && refused.message).not.toContain("Role sessions honor")
  })
})

test(`a confirmed /${STOP_COMMAND_NAME} whose targets all fail is refused with one line per failed target`, async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  await withStateHome("phase4-stop-multi-refused-", async () => {
    const checkout = await repositoryRoot(root)
    const control = await startApprovalControl(
      checkout,
      new AbortController().signal,
      "plans/test-approval",
    )
    const [approval] = await liveApprovals(checkout)
    if (!approval) {
      throw new Error("approval is not registered")
    }
    // A directory where the approval's stop marker file belongs makes its write fail.
    const markerPath = approvalStopPath(await repositoryIdentity(checkout), approval.token)
    await mkdir(markerPath, { recursive: true })
    try {
      const refused = await command(root, STOP_COMMAND_NAME, CONFIRM_FLAG)
      expect(reasonOf(refused)).toBe("command-failed")
      let lines: string[] = []
      if (refused.ok === false) {
        lines = refused.message.split("\n")
      }
      expect(lines).toHaveLength(2)
      expect(lines[0]).toStartWith(UNREADABLE_RUNS_LINE)
      expect(lines[1]).toStartWith("stop failed for plan approval plans/test-approval: ")
    } finally {
      await rm(markerPath, { recursive: true, force: true })
      await control.dispose()
    }
  })
})

test(`a confirmed /${STOP_COMMAND_NAME} that stops one target and fails another succeeds and names both`, async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  await withStateHome("phase4-stop-partial-", async () => {
    const checkout = await repositoryRoot(root)
    const control = await startApprovalControl(
      checkout,
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      const [approval] = await liveApprovals(checkout)
      if (!approval) {
        throw new Error("approval is not registered")
      }
      const text = textOf(await command(root, STOP_COMMAND_NAME, CONFIRM_FLAG))
      expect(approval.label).toBe("plans/test-approval")
      expect(text).toContain("stop requested for plan approval plans/test-approval")
      expect(text).not.toContain(approval.token)
      expect(text).toContain(UNREADABLE_RUNS_LINE)
    } finally {
      await control.dispose()
    }
  })
})

test(`/${STOP_COMMAND_NAME} refuses extra arguments before it looks at any run`, async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-args-", async () => {
    const refused = await command(root, STOP_COMMAND_NAME, `--now ${CONFIRM_FLAG}`)
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain("unexpected argument")
  })
})

test(`/${STOP_PLAN_COMMAND_TEXT.name} without a plan prints its usage and stops nothing`, async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-plan-usage-", async (stateHome) => {
    expect(textOf(await command(root, STOP_PLAN_COMMAND_TEXT.name))).toStartWith(STOP_PLAN_USAGE)
    expect(await readdir(stateHome)).toEqual([])
    const checkoutState = await readdir(join(root, ".makina"), { recursive: true }).catch(() => [])
    expect(checkoutState.filter((entry) => entry.endsWith("stop.requested"))).toEqual([])
  })
})

test(`/${STOP_PLAN_COMMAND_TEXT.name} for a plan that does not exist is refused and writes no stop marker`, async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-plan-", async () => {
    const refused = await command(root, STOP_PLAN_COMMAND_TEXT.name, "no-such-plan")
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain(
      `${commandLabel(STOP_PLAN_COMMAND_TEXT.name)} did not run`,
    )
    expect(refused.ok === false && refused.message).toContain("plan directory not found")
    expect(refused.ok === false && refused.message).not.toContain("an unexpected error occurred")
    expect(
      await Bun.file(stopRequestPath(await repositoryRoot(root), "no-such-plan")).exists(),
    ).toBe(false)
  })
})

test(`/${STOP_PLAN_COMMAND_TEXT.name} removes the notice of work that ended, and stops an approval by its branch`, async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-stop-plan-dismiss-", async () => {
    const checkout = await repositoryRoot(root)
    const ended = await startOperation(checkout, {
      name: "Planning",
      running: "Planning",
      title: "Build math",
      note: "Planning.",
    })
    await ended.settle({ state: "failed", cause: "no model" })
    expect(textOf(await command(root, STOP_PLAN_COMMAND_TEXT.name, ended.ref))).toBe(
      `Dismissed the notice of planning ${ended.ref}.`,
    )
    expect(await readOperations(checkout)).toEqual([])
    const control = await startApprovalControl(
      checkout,
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      expect(
        textOf(await command(root, STOP_PLAN_COMMAND_TEXT.name, "plans/test-approval")),
      ).toStartWith("Stop requested for plan approval of plans/test-approval")
    } finally {
      await control.dispose()
    }
  })
})

test(`a confirmed /${STOP_COMMAND_NAME} that writes a marker aborts the latest turn, and an unconfirmed one does not`, async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-7" }, passThrough)
  const stop = commandRunHandler(hooks, STOP_COMMAND_NAME)
  await withStateHome("phase4-mod-stop-", async () => {
    const control = await startApprovalControl(
      await repositoryRoot(root),
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      expect((await stop(modFake.ctx, { args: "" })).text).toContain("plan approval")
      expect(modFake.aborts).toEqual([])
      expect((await stop(modFake.ctx, { args: CONFIRM_FLAG })).text).toContain(
        "stop requested for plan approval",
      )
    } finally {
      await control.dispose()
    }
  })
  expect(modFake.aborts).toEqual(["turn-7"])
})

test(`a subagent's turn start leaves /${STOP_COMMAND_NAME} aborting the main loop's turn`, async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-main" }, passThrough)
  await turnStart(modFake.ctx, { turnId: "turn-role", agentId: "agent-1" }, passThrough)
  const stop = commandRunHandler(hooks, STOP_COMMAND_NAME)
  await withStateHome("phase4-mod-stop-subagent-", async () => {
    const control = await startApprovalControl(
      await repositoryRoot(root),
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      await stop(modFake.ctx, { args: CONFIRM_FLAG })
    } finally {
      await control.dispose()
    }
  })
  expect(modFake.aborts).toEqual(["turn-main"])
})

test(`a confirmed /${STOP_COMMAND_NAME} with nothing live aborts no turn`, async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-8" }, passThrough)
  const stop = commandRunHandler(hooks, STOP_COMMAND_NAME)
  await withStateHome("phase4-mod-stop-empty-", async () => {
    expect(await stop(modFake.ctx, { args: CONFIRM_FLAG })).toEqual({ text: NOTHING_LIVE_TEXT })
  })
  expect(modFake.aborts).toEqual([])
})

test(`a confirmed /${STOP_COMMAND_NAME} whose every marker fails shows the failure and aborts no turn`, async () => {
  const root = await repository(scratch)
  await unreadableRunState(root)
  const hooks = captureMod()
  const modFake = modContext(root, engineFor(engineBridge(root)))
  const turnStart = hooks.get("turn.start") as TurnStartHandler
  await turnStart(modFake.ctx, { turnId: "turn-9" }, passThrough)
  const stop = commandRunHandler(hooks, STOP_COMMAND_NAME)
  await withStateHome("phase4-mod-stop-failed-", async () => {
    const shown = await stop(modFake.ctx, { args: CONFIRM_FLAG })
    expect(shown.text).toContain(UNREADABLE_RUNS_LINE)
  })
  expect(modFake.aborts).toEqual([])
})
