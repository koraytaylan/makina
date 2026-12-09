import { expect, test } from "bun:test"
import {
  approvalStopPath,
  liveApprovals,
  startApprovalControl,
} from "@makina/core/approvalControl.ts"
import {
  APPROVE_COMMAND_NAME,
  CONFIRM_FLAG,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  STOP_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { loadFactoryConfig } from "@makina/core/config.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { repositoryRoot } from "@makina/core/gitRepository.ts"
import { CANCEL_LABEL } from "@makina/core/nowAction.ts"
import { repositoryIdentity } from "@makina/core/stateHome.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { CLAUDE_COMMAND_CATALOG, commandLabel } from "../src/commandCatalog.ts"
import {
  confirmedArguments,
  RESET_CONFIRM_LABEL,
  STOP_CONFIRM_LABEL,
} from "../src/commandConfirm.ts"
import type { ModHookContext } from "../src/modTypes.js"
import { PANE_TITLE } from "../src/paneModel.ts"
import {
  command,
  commandRunHandler,
  inSession,
  passThrough,
  repository,
  type TurnStartHandler,
  textOf,
} from "./claudeBridgeHarness.ts"
import { answerDialog, DISMISSED } from "./claudeModUiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-command-confirm-")

/** The override the reset tests set first, so a reset has something to remove. */
const OVERRIDE = "reviewer haiku#low"
/** The dialog question and labels the stop confirmation offers. */
const STOP_OPTIONS = [STOP_CONFIRM_LABEL, CANCEL_LABEL]
/** The dialog labels the reset confirmation offers. */
const RESET_OPTIONS = [RESET_CONFIRM_LABEL, CANCEL_LABEL]
/** The line a cancelled destructive command returns. */
const CANCELLED = `${commandLabel(STOP_COMMAND_NAME)} cancelled; nothing changed.`
const RESET_CANCELLED = `${commandLabel(MODEL_RESET_COMMAND_NAME)} cancelled; nothing changed.`
/** The prefix of the stop reply when a plan approval marker was written. */
const APPROVAL_STOPPED = "stop requested for plan approval"
/** The name of the turn the stop tests abort. */
const TURN_ID = "turn-confirm"

/** The stop marker path of the one live plan approval in `root`, which a written marker would make present. */
async function approvalMarkerPresent(root: string): Promise<boolean> {
  const [approval] = await liveApprovals(root)
  if (approval === undefined) {
    throw new Error("expected a live plan approval")
  }
  return pathPresent(approvalStopPath(await repositoryIdentity(root), approval.token))
}

/** The label the stop names the one live plan approval by, as the engine's stop targets spell it. */
async function approvalLabel(root: string): Promise<string> {
  const [approval] = await liveApprovals(root)
  if (approval?.label === undefined) {
    throw new Error("expected a live plan approval with a label")
  }
  return `plan approval ${approval.label}`
}

/** The mod context, its hooks and the turns it aborted, for one live-approval test. */
interface LiveSession {
  readonly ctx: ModHookContext
  readonly hooks: Map<string, unknown>
  readonly aborts: string[]
  readonly toasts: string[]
}

/** Starts one live plan approval in `root` and a main-chat session that owns turn `TURN_ID`. */
async function liveApprovalSession(
  root: string,
  interactive: boolean,
  body: (session: LiveSession) => Promise<void>,
): Promise<void> {
  await inSession(root, interactive, async ({ hooks, fake }) => {
    const turnStart = hooks.get("turn.start") as TurnStartHandler
    await turnStart(fake.ctx, { turnId: TURN_ID }, passThrough)
    const control = await startApprovalControl(
      await repositoryRoot(root),
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      await body({ ctx: fake.ctx, hooks, aborts: fake.aborts, toasts: fake.toasts })
    } finally {
      await control.dispose()
    }
  })
}

test(`the /${MODEL_RESET_COMMAND_NAME} catalog description and its dialog question state one reset scope`, async () => {
  const reset = CLAUDE_COMMAND_CATALOG.find((spec) => spec.name === MODEL_RESET_COMMAND_NAME)
  expect(reset?.description).toBe(
    "Remove every role model override so all roles inherit the main chat model.",
  )
  const questions: string[] = []
  const $ = {
    ui: {
      ask: (question: string): Promise<string> => {
        questions.push(question)
        return Promise.resolve(CANCEL_LABEL)
      },
    },
  } as unknown as ModHookContext
  await confirmedArguments($, MODEL_RESET_COMMAND_NAME, "", true)
  expect(questions).toEqual([
    "Remove every role model override so all roles inherit the main chat model?",
  ])
})

test(`the /${STOP_COMMAND_NAME} catalog description and its dialog question state one stop scope`, async () => {
  const stop = CLAUDE_COMMAND_CATALOG.find((spec) => spec.name === STOP_COMMAND_NAME)
  expect(stop?.description).toBe(
    "Stop every live Makina run, plan approval, auto mode and watch in this checkout, and abort this session's turn.",
  )
  const questions: string[] = []
  const $ = {
    ui: {
      ask: (question: string): Promise<string> => {
        questions.push(question)
        return Promise.resolve(CANCEL_LABEL)
      },
    },
  } as unknown as ModHookContext
  await confirmedArguments($, STOP_COMMAND_NAME, "", true)
  expect(questions).toEqual([
    "Stop every live Makina run, plan approval, auto mode and watch in this checkout?",
  ])
})

test(`the catalog marks exactly the three destructive commands with the ${CONFIRM_FLAG} flag`, () => {
  const destructive = CLAUDE_COMMAND_CATALOG.filter((spec) =>
    spec.argumentHint?.includes(CONFIRM_FLAG),
  )
  const names = destructive.map((spec): string => spec.name).sort(compareCodeUnits)
  const expected: string[] = [APPROVE_COMMAND_NAME, MODEL_RESET_COMMAND_NAME, STOP_COMMAND_NAME]
  expect(names).toEqual(expected.sort(compareCodeUnits))
})

test(`an interactive /${STOP_COMMAND_NAME} asks, and confirming the dialog stops the approval and aborts the turn`, () =>
  withStateHome("claude-command-confirm-stop-", async () => {
    const root = await repository(scratch)
    await liveApprovalSession(root, true, async ({ ctx, hooks, aborts }) => {
      const asked = answerDialog(ctx, [STOP_CONFIRM_LABEL])
      const reply = await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: "" })
      expect(reply.text).toContain(APPROVAL_STOPPED)
      expect(asked.map((step) => step.options)).toEqual([STOP_OPTIONS])
      expect(asked.map((step) => step.header)).toEqual([PANE_TITLE])
      expect(aborts).toEqual([TURN_ID])
    })
  }))

test(`a typed Stop in the /${STOP_COMMAND_NAME} dialog runs nothing, as a cancel does`, () =>
  withStateHome("claude-command-confirm-stop-typed-word-", async () => {
    const root = await repository(scratch)
    await liveApprovalSession(root, true, async ({ ctx, hooks, aborts, toasts }) => {
      answerDialog(ctx, ["Stop"])
      expect(await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: "" })).toEqual({
        text: CANCELLED,
      })
      expect(toasts).toEqual([CANCELLED])
      expect(aborts).toEqual([])
      expect(await approvalMarkerPresent(root)).toBe(false)
    })
  }))

test(`cancelling the /${STOP_COMMAND_NAME} dialog writes no stop marker and aborts no turn`, () =>
  withStateHome("claude-command-confirm-stop-cancel-", async () => {
    const root = await repository(scratch)
    await liveApprovalSession(root, true, async ({ ctx, hooks, aborts, toasts }) => {
      const asked = answerDialog(ctx, [CANCEL_LABEL])
      const reply = await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: "" })
      expect(reply).toEqual({ text: CANCELLED })
      expect(toasts).toEqual([CANCELLED])
      expect(asked).toHaveLength(1)
      expect(aborts).toEqual([])
      expect(await approvalMarkerPresent(root)).toBe(false)
    })
  }))

test(`dismissing the /${STOP_COMMAND_NAME} dialog writes no stop marker and aborts no turn`, () =>
  withStateHome("claude-command-confirm-stop-dismiss-", async () => {
    const root = await repository(scratch)
    await liveApprovalSession(root, true, async ({ ctx, hooks, aborts, toasts }) => {
      answerDialog(ctx, [DISMISSED])
      expect(await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: "" })).toEqual({
        text: CANCELLED,
      })
      expect(toasts).toEqual([CANCELLED])
      expect(aborts).toEqual([])
      expect(await approvalMarkerPresent(root)).toBe(false)
    })
  }))

test(`without a dialog, /${STOP_COMMAND_NAME} names what it would stop and runs only with ${CONFIRM_FLAG}`, () =>
  withStateHome("claude-command-confirm-stop-headless-", async () => {
    const root = await repository(scratch)
    await liveApprovalSession(root, false, async ({ ctx, hooks, aborts }) => {
      const asked = answerDialog(ctx, [])
      const named = await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: "" })
      expect(named.text).toBe(
        `Stopping would request a stop for: ${await approvalLabel(root)}. Run /${STOP_COMMAND_NAME} ${CONFIRM_FLAG} to stop them.`,
      )
      expect(asked).toHaveLength(0)
      expect(await approvalMarkerPresent(root)).toBe(false)
      const stopped = await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: CONFIRM_FLAG })
      expect(stopped.text).toContain(APPROVAL_STOPPED)
      expect(asked).toHaveLength(0)
      expect(aborts).toEqual([TURN_ID])
    })
  }))

test(`a typed ${CONFIRM_FLAG} in an interactive session runs /${STOP_COMMAND_NAME} without asking`, () =>
  withStateHome("claude-command-confirm-stop-typed-", async () => {
    const root = await repository(scratch)
    await liveApprovalSession(root, true, async ({ ctx, hooks }) => {
      const asked = answerDialog(ctx, [])
      expect(
        (await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, { args: CONFIRM_FLAG })).text,
      ).toContain(APPROVAL_STOPPED)
      expect(asked).toHaveLength(0)
    })
  }))

test(`an interactive /${MODEL_RESET_COMMAND_NAME} asks, and confirming the dialog removes every override`, () =>
  withStateHome("claude-command-confirm-reset-", async () => {
    const root = await repository(scratch)
    expect(textOf(await command(root, MODEL_COMMAND_NAME, OVERRIDE))).toContain(
      "Reviewer model set",
    )
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [RESET_CONFIRM_LABEL])
      const reply = await commandRunHandler(hooks, MODEL_RESET_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe("All roles use the main chat model now; the chat model is unchanged.")
      expect(asked.map((step) => step.options)).toEqual([RESET_OPTIONS])
    })
    expect((await loadFactoryConfig(root)).models).toEqual({})
  }))

test(`a typed Reset in the /${MODEL_RESET_COMMAND_NAME} dialog removes nothing`, () =>
  withStateHome("claude-command-confirm-reset-typed-word-", async () => {
    const root = await repository(scratch)
    await command(root, MODEL_COMMAND_NAME, OVERRIDE)
    await inSession(root, true, async ({ hooks, fake }) => {
      answerDialog(fake.ctx, ["Reset"])
      expect(
        await commandRunHandler(hooks, MODEL_RESET_COMMAND_NAME)(fake.ctx, { args: "" }),
      ).toEqual({
        text: RESET_CANCELLED,
      })
    })
    expect((await loadFactoryConfig(root)).models.reviewer).toBe("haiku#low")
  }))

test(`cancelling the /${MODEL_RESET_COMMAND_NAME} dialog keeps every override`, () =>
  withStateHome("claude-command-confirm-reset-cancel-", async () => {
    const root = await repository(scratch)
    await command(root, MODEL_COMMAND_NAME, OVERRIDE)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [CANCEL_LABEL])
      const reply = await commandRunHandler(hooks, MODEL_RESET_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply).toEqual({ text: RESET_CANCELLED })
      expect(fake.toasts).toEqual([RESET_CANCELLED])
      expect(asked).toHaveLength(1)
    })
    expect((await loadFactoryConfig(root)).models.reviewer).toBe("haiku#low")
  }))

test(`without a dialog, /${MODEL_RESET_COMMAND_NAME} names the reset and runs only with ${CONFIRM_FLAG}`, () =>
  withStateHome("claude-command-confirm-reset-headless-", async () => {
    const root = await repository(scratch)
    await command(root, MODEL_COMMAND_NAME, OVERRIDE)
    await inSession(root, false, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const named = await commandRunHandler(hooks, MODEL_RESET_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(named.text).toContain(`Run /${MODEL_RESET_COMMAND_NAME} ${CONFIRM_FLAG} to reset.`)
      expect(asked).toHaveLength(0)
      expect((await loadFactoryConfig(root)).models.reviewer).toBe("haiku#low")
      await commandRunHandler(hooks, MODEL_RESET_COMMAND_NAME)(fake.ctx, { args: CONFIRM_FLAG })
      expect(asked).toHaveLength(0)
    })
    expect((await loadFactoryConfig(root)).models).toEqual({})
  }))
