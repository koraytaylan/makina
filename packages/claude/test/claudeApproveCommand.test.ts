import { expect, test } from "bun:test"
import { APPROVE_COMMAND_NAME, CONFIRM_FLAG, STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import {
  APPROVE_AND_START_LABEL,
  APPROVE_CONFIRM_LABEL,
  APPROVE_START_FLAG,
  CANCEL_LABEL,
} from "@makina/core/nowAction.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import type { MakinaCommand } from "@makina/core/pluginContract.ts"
import type { CommandRequest } from "@makina/core/sessions.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { NO_REPORT_SESSION_TEXT } from "../src/approveCommand.ts"
import type { HostCommandResult } from "../src/bridgeProtocol.ts"
import { confirmedArguments } from "../src/commandConfirm.ts"
import { runHostCommand } from "../src/commands.ts"
import type { ModHookContext } from "../src/modTypes.js"
import { command, repository } from "./claudeBridgeHarness.ts"

const scratch = scratchDirectories("claude-approve-command-")

/** The main session the approval reports to. */
const SESSION_ID = "main-session"

/** A checkout with one pending planning batch, and that batch's branch. */
async function pendingBatch(): Promise<{ root: string; branch: string }> {
  const root = await repository(scratch)
  const batch = await createPlanningBranch(root, "widgets", "main", [
    { slug: "add-widget", objective: "Add a widget", dependsOn: [] },
  ])
  return { root, branch: batch.branch }
}

/** The core approval command, recording each request it is run with. */
function recordingApproval(): { approval: MakinaCommand; requests: CommandRequest[] } {
  const requests: CommandRequest[] = []
  const approval: MakinaCommand = {
    name: APPROVE_COMMAND_NAME,
    description: "approve",
    execute: (input) => {
      requests.push(input)
      return Promise.resolve()
    },
  }
  return { approval, requests }
}

/** Runs /makina-approve as the engine does for this session, with the core's `approval` registered. */
function approve(root: string, args: string, approval?: MakinaCommand): Promise<HostCommandResult> {
  return runHostCommand(
    { projectDir: root, sessionId: SESSION_ID, commands: { find: () => approval } },
    APPROVE_COMMAND_NAME,
    args,
  )
}

test(`/${APPROVE_COMMAND_NAME} without ${CONFIRM_FLAG} names the only pending batch it would land, and admits nothing`, () =>
  withStateHome("claude-approve-preview-", async () => {
    const { root, branch } = await pendingBatch()
    const { approval, requests } = recordingApproval()
    const result = await approve(root, "", approval)
    expect(result).toEqual({
      ok: true,
      text: `Approving ${branch} would squash-merge the exact independently reviewed batch into configured base_branch. Run /${APPROVE_COMMAND_NAME} ${CONFIRM_FLAG} to approve it.`,
    })
    expect(requests).toEqual([])
  }))

test(`/${APPROVE_COMMAND_NAME} without ${CONFIRM_FLAG} names every pending batch when several are pending`, () =>
  withStateHome("claude-approve-several-", async () => {
    const { root, branch } = await pendingBatch()
    const second = await createPlanningBranch(root, "gadgets", "main", [
      { slug: "add-gadget", objective: "Add a gadget", dependsOn: [] },
    ])
    const { approval, requests } = recordingApproval()
    const result = await approve(root, "", approval)
    expect(result).toMatchObject({
      ok: true,
      text: expect.stringContaining(`Approving ${second.branch}, ${branch}`),
    })
    expect(requests).toEqual([])
  }))

test(`/${APPROVE_COMMAND_NAME} ${CONFIRM_FLAG} runs the core's approval for this session with the typed target`, () =>
  withStateHome("claude-approve-run-", async () => {
    const { root, branch } = await pendingBatch()
    const { approval, requests } = recordingApproval()
    const result = await approve(root, `${branch} ${CONFIRM_FLAG}`, approval)
    expect(result).toEqual({
      ok: true,
      text: `Approval of ${branch} submitted: /${STOP_COMMAND_NAME} cancels it before anything more lands, and the report arrives in this conversation when it settles.`,
    })
    expect(requests).toEqual([
      { [SESSION_ID_FIELD]: SESSION_ID, prompt: { text: `/${APPROVE_COMMAND_NAME} ${branch}` } },
    ])
  }))

test(`/${APPROVE_COMMAND_NAME} ${APPROVE_START_FLAG} and ${CONFIRM_FLAG} in either order reach the core's approval as one ${APPROVE_START_FLAG} command`, () =>
  withStateHome("claude-approve-start-", async () => {
    const { root, branch } = await pendingBatch()
    const forms = [
      `${branch} ${APPROVE_START_FLAG} ${CONFIRM_FLAG}`,
      `${CONFIRM_FLAG} ${branch} ${APPROVE_START_FLAG}`,
      `${branch} ${CONFIRM_FLAG} ${APPROVE_START_FLAG}`,
    ]
    const runs = await Promise.all(
      forms.map(async (form) => {
        const { approval, requests } = recordingApproval()
        return { result: await approve(root, form, approval), requests }
      }),
    )
    for (const { result, requests } of runs) {
      expect(result).toMatchObject({ ok: true })
      expect(requests).toEqual([
        {
          [SESSION_ID_FIELD]: SESSION_ID,
          prompt: { text: `/${APPROVE_COMMAND_NAME} ${branch} ${APPROVE_START_FLAG}` },
        },
      ])
    }
  }))

test(`/${APPROVE_COMMAND_NAME} ${APPROVE_START_FLAG} alone, with ${CONFIRM_FLAG}, approves every pending batch and starts the one plan`, () =>
  withStateHome("claude-approve-start-bare-", async () => {
    const { root } = await pendingBatch()
    const { approval, requests } = recordingApproval()
    const result = await approve(root, `${APPROVE_START_FLAG} ${CONFIRM_FLAG}`, approval)
    expect(result).toMatchObject({ ok: true })
    expect(requests).toEqual([
      {
        [SESSION_ID_FIELD]: SESSION_ID,
        prompt: { text: `/${APPROVE_COMMAND_NAME} ${APPROVE_START_FLAG}` },
      },
    ])
  }))

test(`/${APPROVE_COMMAND_NAME} ${APPROVE_START_FLAG} without ${CONFIRM_FLAG} previews the command that carries both flags, and admits nothing`, () =>
  withStateHome("claude-approve-start-preview-", async () => {
    const { root, branch } = await pendingBatch()
    const { approval, requests } = recordingApproval()
    const result = await approve(root, `${branch} ${APPROVE_START_FLAG}`, approval)
    expect(result).toMatchObject({
      ok: true,
      text: expect.stringContaining(
        `Run /${APPROVE_COMMAND_NAME} ${branch} ${APPROVE_START_FLAG} ${CONFIRM_FLAG} to approve it.`,
      ),
    })
    expect(requests).toEqual([])
  }))

test(`/${APPROVE_COMMAND_NAME} refuses a target that selects no batch before anything is admitted`, () =>
  withStateHome("claude-approve-unknown-", async () => {
    const { root } = await pendingBatch()
    const { approval, requests } = recordingApproval()
    const result = await approve(root, `plans/missing ${CONFIRM_FLAG}`, approval)
    expect(result).toMatchObject({ ok: false, reason: "command-failed" })
    expect(requests).toEqual([])
  }))

test(`/${APPROVE_COMMAND_NAME} ${CONFIRM_FLAG} without a session id to report to is refused, and admits nothing`, () =>
  withStateHome("claude-approve-no-session-", async () => {
    const { root } = await pendingBatch()
    const result = await command(root, APPROVE_COMMAND_NAME, CONFIRM_FLAG)
    expect(result).toMatchObject({ ok: false, reason: "command-failed" })
    expect(JSON.stringify(result)).toContain(NO_REPORT_SESSION_TEXT)
  }))

test(`the /${APPROVE_COMMAND_NAME} dialog names the typed target, or every pending batch, and confirms with the target kept`, async () => {
  const questions: string[] = []
  const answers = [APPROVE_CONFIRM_LABEL, APPROVE_CONFIRM_LABEL, CANCEL_LABEL]
  const $ = {
    ui: {
      ask: (question: string): Promise<string> => {
        questions.push(question)
        return Promise.resolve(answers.shift() ?? CANCEL_LABEL)
      },
    },
  } as unknown as ModHookContext
  expect(await confirmedArguments($, APPROVE_COMMAND_NAME, "plans/widgets", true)).toBe(
    `plans/widgets ${CONFIRM_FLAG}`,
  )
  expect(await confirmedArguments($, APPROVE_COMMAND_NAME, "", true)).toBe(CONFIRM_FLAG)
  expect(await confirmedArguments($, APPROVE_COMMAND_NAME, "plans/widgets", true)).toBeUndefined()
  expect(await confirmedArguments($, APPROVE_COMMAND_NAME, `2 ${CONFIRM_FLAG}`, true)).toBe(
    `2 ${CONFIRM_FLAG}`,
  )
  expect(await confirmedArguments($, APPROVE_COMMAND_NAME, "2", false)).toBe("2")
  // The start flag is kept for the command, and never named as part of the target.
  answers.push(APPROVE_AND_START_LABEL, APPROVE_CONFIRM_LABEL)
  expect(
    await confirmedArguments($, APPROVE_COMMAND_NAME, `plans/widgets ${APPROVE_START_FLAG}`, true),
  ).toBe(`plans/widgets ${APPROVE_START_FLAG} ${CONFIRM_FLAG}`)
  expect(
    await confirmedArguments($, APPROVE_COMMAND_NAME, APPROVE_START_FLAG, true),
  ).toBeUndefined()
  expect(questions).toEqual([
    "Approve plans/widgets and squash-merge it into the configured base branch?",
    "Approve every pending planning batch and squash-merge them into the configured base branch?",
    "Approve plans/widgets and squash-merge it into the configured base branch?",
    "Approve plans/widgets and squash-merge it into the configured base branch? If approval publishes exactly one plan, Makina will start implementing it automatically.",
    "Approve every pending planning batch and squash-merge them into the configured base branch? If approval publishes exactly one plan, Makina will start implementing it automatically.",
  ])
})

test("each confirm label carries a check mark, so a typed label without it confirms nothing", async () => {
  for (const label of [APPROVE_CONFIRM_LABEL]) {
    expect(label.endsWith(" ✓")).toBe(true)
  }
  const $ = {
    ui: { ask: () => Promise.resolve(APPROVE_CONFIRM_LABEL.replace(" ✓", "")) },
  } as unknown as ModHookContext
  expect(await confirmedArguments($, APPROVE_COMMAND_NAME, "plans/widgets", true)).toBeUndefined()
})
