/** The advice a notice of a resume that did not start ends with. */
import { expect, test } from "bun:test"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import { unreadableLockAdvice } from "../src/pluginResumeNotices.ts"

test("the advice for a run lock that cannot be read names the lock to repair or remove and each host's implement step", () => {
  const planDir = "docs/plans/0001-notice"
  const lock = "/repo/.makina/factory/0001-notice/run.lock"
  const typed = unreadableLockAdvice("code-mode", planDir, lock)
  const direct = unreadableLockAdvice("direct", planDir, lock)
  for (const text of [typed, direct]) {
    expect(text).toContain(`if no run is active, repair or remove ${lock}`)
    // Nothing is known to hold such a lock, so nothing is said to release it.
    expect(text).not.toContain("released")
  }
  expect(typed).toContain(`/${IMPLEMENT_COMMAND_NAME} ${planDir}`)
  expect(direct).toContain(`the implement tool with plan ${planDir}`)
  expect(direct).not.toContain(`/${IMPLEMENT_COMMAND_NAME}`)
})
