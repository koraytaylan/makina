/** Returning a task checkout the host left as found: the commands its refusal names, wherever the checkout was left, removed or kept. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { settleLeftCheckouts } from "../src/leftCheckouts.ts"
import { loadPlan } from "../src/plan.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { verifyFactoryRunAdmission } from "../src/recoverAdmission.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  markedCheckoutRefusal,
  returnBranchCommands,
  returnCommands,
} from "../src/taskCheckoutLeft.ts"
import { removeFixtures, sh } from "./execution.ts"
import { RECOVERY_TEST_TIMEOUT_MS, REL, recoveryDirectories, SLUG } from "./recoverFixture.ts"
import { required } from "./required.ts"
import {
  COMMANDS,
  COMMITTED,
  type Fixture,
  hold,
  markedCheckout,
  markedOnAnotherBranch,
  namedCommands,
  ROOT_COMMANDS,
  refusal,
  SESSION,
  SESSION_REASON,
  savedMark,
  TASK,
  TASK_BRANCH,
} from "./taskCheckoutLeftFixtures.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

/** The commit a reviewer's work is left in, and where that commit stays reachable once the checkout is returned. */
const BRANCH_STATES = [
  ["on its own branch", "", ""],
  ["on another branch", "git switch -q -c elsewhere", "elsewhere"],
  [
    "on another branch with its task branch deleted",
    `git switch -q -c elsewhere && git branch -q -D ${TASK_BRANCH}`,
    "elsewhere",
  ],
] as const

test.each(BRANCH_STATES)(
  "the commands the refusal of a task checkout left %s names return it, so the start's settle clears its mark",
  async (_state, leave, reachableFrom) => {
    const h = await markedCheckout()
    expect((await sh(h.taskPath, `${leave || ":"}`)).code).toBe(0)
    await hold(h, COMMITTED)
    const held = await revParse(h.taskPath, "HEAD")
    const checkpoint = required(await loadCheckpoint(h.root, SLUG), "the saved checkpoint")
    const refused = required(await markedCheckoutRefusal(h.root, checkpoint), "the mark's refusal")
    const named = required(
      COMMANDS.exec(refused)?.groups?.commands,
      "the commands the refusal names",
    )
    expect(named).toBe(returnCommands(TASK_BRANCH, h.head))
    await forEachSequentially(named.split(", then "), async (command) => {
      expect(await sh(h.taskPath, command)).toMatchObject({ code: 0 })
    })
    expect(await settleLeftCheckouts(h.root, checkpoint)).toEqual([
      `task ${TASK}: its checkout is clean at ${shortOid(h.head)}, the commit the host had left it at, so it is used again`,
    ])
    expect(await savedMark(h)).toBeUndefined()
    expect(await revParse(h.taskPath, "HEAD")).toBe(h.head)
    const kept = await gitOk(h.root, ["branch", "--contains", held, "--format=%(refname:short)"])
    expect(kept.trim()).toBe(reachableFrom)
  },
)

test("a marked task checkout left on another branch is refused with the mark's own commands at a recovery and at read-only admission, and running them clears it at the next start", async () => {
  const h = await markedOnAnotherBranch()
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  const config = parseFactoryConfig("")
  const own = refusal(h)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(own)
  await expect(verifyFactoryRunAdmission(h.root, plan, config)).rejects.toThrow(own)
  await forEachSequentially(namedCommands(own), async (command) => {
    expect(await sh(h.taskPath, command)).toMatchObject({ code: 0 })
  })
  await recoverFactoryRun(h.root, "4")
  expect(await savedMark(h)).toBeUndefined()
  await verifyFactoryRunAdmission(h.root, plan, config)
})

test("an unmarked task checkout left on another branch is still refused as outside factory ownership", async () => {
  const h = await markedOnAnotherBranch()
  const checkpoint = required(await loadCheckpoint(h.root, SLUG), "the saved checkpoint")
  checkpoint.tasks[TASK].checkoutLeft = undefined
  await saveCheckpoint(h.root, checkpoint)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: checkout is outside factory ownership: ${h.taskPath}`,
  )
})

/** How a person can remove a task checkout: Git's own removal, or deleting the directory, which leaves its registration. */
const REMOVALS = [
  [
    "git worktree remove",
    (h: Fixture) => gitOk(h.root, ["worktree", "remove", "--force", h.taskPath]),
  ],
  ["deleting the directory", (h: Fixture) => rm(h.taskPath, { recursive: true, force: true })],
] as const

const SESSION_MARK = { reason: SESSION_REASON, session: SESSION }

test.each(REMOVALS)(
  "a mark whose checkout was removed by %s while its branch is at the recorded head is cleared by a start's settle, whether or not it names a session, and kept by the automatic repair's settle when it does",
  async (_removal, remove) => {
    const h = await markedCheckout()
    await remove(h)
    const named = { ...SESSION_MARK, head: h.head }
    h.checkpoint.tasks[TASK].checkoutLeft = named
    await saveCheckpoint(h.root, h.checkpoint)
    expect(await settleLeftCheckouts(h.root, h.checkpoint, { keepsSessionMarks: true })).toEqual([])
    expect(await savedMark(h)).toEqual(named)
    expect(await settleLeftCheckouts(h.root, h.checkpoint)).toHaveLength(1)
    expect(await savedMark(h)).toBeUndefined()
  },
)

test.each(REMOVALS)(
  "a mark whose checkout was removed by %s while its branch is past the recorded head is refused with commands that run from the repository root, and running them clears it",
  async (_removal, remove) => {
    const h = await markedCheckout()
    await hold(h, COMMITTED)
    await remove(h)
    const refused = required(
      await markedCheckoutRefusal(h.root, h.checkpoint),
      "the mark's refusal",
    )
    expect(refused).toContain(`dropping whatever ${TASK_BRANCH} holds past it`)
    const commands = required(
      ROOT_COMMANDS.exec(refused)?.groups?.commands,
      "the commands the refusal names",
    ).split(", then ")
    let registered: string | undefined
    if (_removal === "deleting the directory") {
      registered = h.taskPath
    }
    expect(commands).toEqual(returnBranchCommands(TASK_BRANCH, h.head, registered))
    await forEachSequentially(commands, async (command) => {
      expect(await sh(h.root, command)).toMatchObject({ code: 0 })
    })
    expect(await settleLeftCheckouts(h.root, h.checkpoint)).toHaveLength(1)
    expect(await savedMark(h)).toBeUndefined()
    expect(await revParse(h.root, TASK_BRANCH)).toBe(h.head)
  },
)
