/** The person's base checkout beside the baseline proof and the preservation of interrupted integration edits. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock } from "../src/checkpointLock.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { noop } from "../src/noop.ts"
import { verifiedExecutionBaseline } from "../src/recoverAdmission.ts"
import { preserveIntegrationEdits } from "../src/recoverPreserve.ts"
import { removeFixtures } from "./execution.ts"
import {
  completedFixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SLUG,
} from "./recoverFixture.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("an uncommitted plan record in the base checkout names its path in the baseline refusal", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
  await writeFile(join(h.root, REL, "notes.md"), "an uncommitted plan record\n")
  const failure = preserveIntegrationEdits(h.root, h.plan, h.config)
  await expect(failure).rejects.toThrow(
    `Execution baseline checkout changed before preserving interrupted integration edits: the plan records under docs/plans have uncommitted changes in ${h.root} (${REL}/notes.md)`,
  )
})

test("the person's uncommitted changes outside the plan records never stop the baseline proof or the preservation, and stay as they are", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
  await writeFile(join(h.root, "user.ts"), "unrelated user work\n")
  await gitOk(h.root, ["add", "--", "user.ts"])
  await writeFile(join(h.root, "untracked.ts"), "more user work\n")
  const before = await gitOk(h.root, ["status", "--porcelain"])
  const baseline = await verifiedExecutionBaseline(h.root, h.plan, h.config, noop)
  await baseline.unchanged()
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(await preserveIntegrationEdits(h.root, h.plan, h.config)).toBe(
      await revParse(h.path, "HEAD"),
    )
  } finally {
    await release()
  }
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  expect(await gitOk(h.root, ["diff", "--cached", "--name-only"])).toBe("user.ts\n")
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
})
