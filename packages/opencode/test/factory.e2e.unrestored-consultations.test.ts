import { expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { shortOid } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { returnCommands } from "@makina/core/taskCheckoutLeft.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { required } from "@makina/core/test/required.ts"
import { savedTask, TASK_FILE, VIABLE } from "./factoryE2eConsultation.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, devWork } from "./factoryE2eScripts.ts"
import {
  everCommitted,
  leaveStrayFile,
  runUnrestorable,
  STRAY_FILE,
  UNSTOPPABLE,
  unstoppableConsultation,
  unstoppableReviewer,
} from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

/** A developer whose first attempt at the first task reports a failure, which the host consults on. */
const STUCK_ONCE: ScriptHandler = ({ task: file, ordinal, prompt }) => {
  if (file === TASK_FILE && ordinal === 1) {
    return failedReport("Stuck", ["Tried"], ["failed"])
  }
  return devWork(prompt)
}

/** A consultation that leaves a stray file in the checkout it was only to read. */
const STRAY_CONSULTATION: ScriptHandler = async ({ prompt }) => {
  await leaveStrayFile(checkoutOf(prompt))
  return VIABLE
}

/** What the checkpoint says happened to a task checkout a consultation changed. */
function consultationChanged(worktree: string, head: string): string {
  return `the read-only architect consultation changed the task checkout ${worktree} (HEAD ${shortOid(head)} -> ${shortOid(head)}) and the host could not restore it`
}

test(
  "a consultation's edit the host cannot undo fails the task, stays out of every commit of the task branch and is left in the checkout",
  async () => {
    const h = await harness("unrestored-consultation", "true", {
      develop: STUCK_ONCE,
      architect: STRAY_CONSULTATION,
      takeover: () => {
        throw new Error("a task whose checkout was left as found reaches no architect")
      },
      review: ACCEPT,
    })
    const result = await runUnrestorable(h)
    expect(result).toStartWith("failed:")
    const task = await savedTask(h)
    expect(task?.stage).toBe("failed")
    expect(await everCommitted(h, task?.branch ?? "")).not.toContain(STRAY_FILE)
    expect(await Bun.file(join(task?.worktree ?? "", STRAY_FILE)).exists()).toBe(true)
    expect(result).toContain("the host could not restore it")
    expect(result).toContain("The host left the task checkout as it found it")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the run after a consultation's edit the host could not undo is refused with the checkout and what to do there, and goes on once the checkout is clean at the consulted commit",
  async () => {
    const h = await harness("unrestored-consultation-next-run", "true", {
      develop: STUCK_ONCE,
      architect: STRAY_CONSULTATION,
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    expect(await runUnrestorable(h)).toStartWith("failed:")
    const task = required(await savedTask(h), "the failed task")
    const head = await revParse(task.worktree, "HEAD")
    const reason = consultationChanged(task.worktree, head)
    expect(task.checkoutLeft).toEqual({ head, reason })
    expect(await h.run()).toBe(
      `refused: the host left the checkout ${task.worktree} of ${task.branch} as it found it and commits nothing in it: ${reason}. Inspect what it holds, then return it to ${head}, dropping whatever ${task.branch} holds past it (in that checkout: ${returnCommands(task.branch, head)}) and run the plan again or retry the task; a clean checkout at that commit is used again`,
    )
    expect(await everCommitted(h, task.branch)).not.toContain(STRAY_FILE)
    await rm(join(task.worktree, STRAY_FILE))
    expect(await h.run()).toStartWith("completed:")
    expect((await savedTask(h))?.checkoutLeft).toBeUndefined()
    expect(await everCommitted(h, "main")).not.toContain(STRAY_FILE)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a consultation whose session cannot be confirmed stopped marks the task's checkout with that session, and the next run uses the checkout again once it is proven clean",
  async () => {
    const h = await harness("unconfirmed-consultation", "true", {
      develop: STUCK_ONCE,
      architect: () => VIABLE,
      takeover: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    const unstopped = unstoppableConsultation(h)
    expect(await h.run()).toStartWith("failed:")
    const session = required(unstopped(), "the session the host could not stop")
    const task = required(await savedTask(h), "the failed task")
    expect(task.checkoutLeft).toEqual({
      head: await revParse(task.worktree, "HEAD"),
      reason: `the read-only architect consultation session ${session} could not be confirmed stopped (cannot confirm interruption of a role session: ${UNSTOPPABLE})`,
      session,
    })
    expect(h.logs).toContainEqual(
      expect.stringContaining("failure record not committed, the checkout is left as found"),
    )
    expect(await h.run()).toStartWith("completed:")
    expect((await savedTask(h))?.checkoutLeft).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a task reviewer whose session cannot be confirmed stopped marks the task's checkout with that session and commits nothing in it, and the next run uses the checkout again once it is proven clean",
  async () => {
    const h = await harness("unconfirmed-reviewer", "true", {
      develop: ({ prompt }) => devWork(prompt),
      review: ACCEPT,
    })
    const unstopped = unstoppableReviewer(h, TASK_FILE)
    expect(await h.run()).toStartWith("failed:")
    const session = required(unstopped(), "the session the host could not stop")
    const task = required(await savedTask(h), "the failed task")
    const head = await revParse(task.worktree, "HEAD")
    expect(task.checkoutLeft).toEqual({
      head,
      reason: `the read-only task reviewer session ${session} could not be confirmed stopped (cannot confirm interruption of a role session: ${UNSTOPPABLE})`,
      session,
    })
    expect(await revParse(h.root, task.branch)).toBe(required(task.checkoutLeft, "the mark").head)
    expect(h.logs).toContainEqual(
      expect.stringContaining("failure record not committed, the checkout is left as found"),
    )
    expect(await h.run()).toStartWith("completed:")
    expect((await savedTask(h))?.checkoutLeft).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)
