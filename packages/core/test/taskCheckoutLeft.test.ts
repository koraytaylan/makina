/** The mark of a task checkout the host left as found: what admission, recovery and the validator do with one. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { validCheckpoint } from "../src/checkpointValidate.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { isAncestor, revParse } from "../src/gitRepository.ts"
import { settleLeftCheckouts } from "../src/leftCheckouts.ts"
import { loadPlan } from "../src/plan.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { verifyFactoryRunAdmission } from "../src/recoverAdmission.ts"
import { markCheckoutLeft, returnCommands } from "../src/taskCheckoutLeft.ts"
import { removeFixtures } from "./execution.ts"
import {
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SHA1_HEX_LENGTH,
  SLUG,
} from "./recoverFixture.ts"
import {
  HELD,
  hold,
  markedCheckout,
  REASON,
  refusal,
  SESSION,
  SESSION_REASON,
  STRAY,
  savedMark,
  TASK,
  TASK_BRANCH,
} from "./taskCheckoutLeftFixtures.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("recovery clears the mark of a task checkout proven clean at the commit it was left at, then advances it", async () => {
  const h = await markedCheckout()
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain(
    `task ${TASK}: its checkout is clean at ${shortOid(h.head)}, the commit the host had left it at, so it is used again`,
  )
  expect(await savedMark(h)).toBeUndefined()
  const advanced = await revParse(h.taskPath, "HEAD")
  expect(advanced).not.toBe(h.head)
  expect(await isAncestor(h.root, h.head, advanced)).toBe(true)
})

test("recovery clears the mark of a task whose checkout is gone while its branch holds nothing past that commit", async () => {
  const h = await markedCheckout()
  await gitOk(h.root, ["worktree", "remove", "--force", h.taskPath])
  await recoverFactoryRun(h.root, "4")
  expect(await savedMark(h)).toBeUndefined()
  expect(await isAncestor(h.root, h.head, await revParse(h.taskPath, "HEAD"))).toBe(true)
})

test("recovery, a later locked start, clears a mark that names a session not confirmed stopped once the checkout is proven clean", async () => {
  const h = await markedCheckout()
  h.checkpoint.tasks[TASK].checkoutLeft = { head: h.head, reason: SESSION_REASON, session: SESSION }
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  expect(await savedMark(h)).toBeUndefined()
})

test("the settle of a start clears the mark of a clean checkout that names a session, and the settle that keeps session marks leaves it", async () => {
  const h = await markedCheckout()
  const left = { head: h.head, reason: SESSION_REASON, session: SESSION }
  h.checkpoint.tasks[TASK].checkoutLeft = left
  await saveCheckpoint(h.root, h.checkpoint)
  expect(await settleLeftCheckouts(h.root, h.checkpoint, { keepsSessionMarks: true })).toEqual([])
  expect(await savedMark(h)).toEqual(left)
  expect(await settleLeftCheckouts(h.root, h.checkpoint)).toEqual([
    `task ${TASK}: its checkout is clean at ${shortOid(h.head)}, the commit the host had left it at, so it is used again`,
  ])
  expect(await savedMark(h)).toBeUndefined()
})

test("marking a checkout that is already marked keeps one mark naming the first session, with every reason once", async () => {
  const h = await markedCheckout()
  const run = { root: h.root, checkpoint: h.checkpoint, tstate: h.checkpoint.tasks[TASK] }
  const second = {
    head: h.head,
    reason: "the second reviewer session ses_b could not be confirmed stopped",
    session: "ses_b",
  }
  h.checkpoint.tasks[TASK].checkoutLeft = undefined
  await markCheckoutLeft(run, { head: h.head, reason: SESSION_REASON, session: SESSION })
  await markCheckoutLeft(run, second)
  await markCheckoutLeft(run, second)
  await markCheckoutLeft(run, { head: h.head, reason: REASON })
  expect(await savedMark(h)).toEqual({
    head: h.head,
    reason: `${SESSION_REASON}; also ${second.reason}; also ${REASON}`,
    session: SESSION,
  })
})

test("recovery refuses a checkout left with a session not confirmed stopped that holds a stray file, and says the run that left it uses it no more", async () => {
  const h = await markedCheckout()
  h.checkpoint.tasks[TASK].checkoutLeft = { head: h.head, reason: SESSION_REASON, session: SESSION }
  await saveCheckpoint(h.root, h.checkpoint)
  await hold(h, STRAY)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: the host left the checkout ${h.taskPath} of ${TASK_BRANCH} as it found it and commits nothing in it: ${SESSION_REASON}. That session may still write there, so no retry of the task in the run that left it uses the checkout. Once that run has ended, inspect what the checkout holds, then return it to ${h.head}, dropping whatever ${TASK_BRANCH} holds past it (in that checkout: ${returnCommands(TASK_BRANCH, h.head)}) and run the plan again; a clean checkout at that commit is used again`,
  )
})

test.each(HELD)(
  "recovery refuses a task checkout the host left as found that holds %s, and advances nothing",
  async (held) => {
    const h = await markedCheckout()
    await hold(h, held)
    const heads = [await revParse(h.path, "HEAD"), await revParse(h.taskPath, "HEAD")]
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(refusal(h))
    expect([await revParse(h.path, "HEAD"), await revParse(h.taskPath, "HEAD")]).toEqual(heads)
    expect(await gitOk(h.taskPath, ["log", "--format=%s", "-1"])).not.toContain("recover")
    expect(await savedMark(h)).toEqual({ head: h.head, reason: REASON })
  },
)

test("read-only admission refuses a task checkout the host left as found with its own remedy, and admits it once it is clean at that commit", async () => {
  const unmarked = await fixture()
  await recoverFactoryRun(unmarked.root, "4")
  const head = await revParse(unmarked.taskPath, "HEAD")
  const checkpoint = await loadCheckpoint(unmarked.root, SLUG)
  if (checkpoint === undefined) {
    throw new Error("the recovered run saved no checkpoint")
  }
  checkpoint.tasks[TASK].checkoutLeft = { head, reason: REASON }
  await saveCheckpoint(unmarked.root, checkpoint)
  const h = { ...unmarked, head }
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  const config = parseFactoryConfig("")
  await hold(h, STRAY)
  await expect(verifyFactoryRunAdmission(h.root, plan, config)).rejects.toThrow(refusal(h))
  await gitOk(h.taskPath, ["clean", "-fd"])
  const admission = await verifyFactoryRunAdmission(h.root, plan, config)
  expect(admission.checkpoint?.tasks[TASK]?.checkoutLeft).toEqual({ head, reason: REASON })
})

/** A full object id, as a checkpoint must hold one. */
const OBJECT_ID = "a".repeat(SHA1_HEX_LENGTH)

test.each([
  ["its commit and its reason", { head: OBJECT_ID, reason: REASON }, true],
  [
    "its commit, its reason and the session not confirmed stopped",
    { head: OBJECT_ID, reason: SESSION_REASON, session: SESSION },
    true,
  ],
  ["an empty session", { head: OBJECT_ID, reason: SESSION_REASON, session: "" }, false],
  ["a session that is no text", { head: OBJECT_ID, reason: SESSION_REASON, session: true }, false],
  ["a branch name for its commit", { head: "main", reason: REASON }, false],
  ["no reason", { head: OBJECT_ID }, false],
  ["no commit", { reason: REASON }, false],
  ["an unknown key", { head: OBJECT_ID, reason: REASON, path: "/tmp" }, false],
  ["a string", REASON, false],
])("a checkpoint whose task mark holds %s validates: %p", async (_name, checkoutLeft, valid) => {
  const { checkpoint } = await fixture()
  const marked = structuredClone(checkpoint) as unknown as {
    tasks: Record<string, Record<string, unknown>>
  }
  // A checkpoint an older version wrote has no mark and still validates.
  expect(validCheckpoint(structuredClone(checkpoint), SLUG)).toBe(true)
  Object.assign(marked.tasks[TASK], { checkoutLeft })
  expect(validCheckpoint(marked, SLUG)).toBe(valid)
})
