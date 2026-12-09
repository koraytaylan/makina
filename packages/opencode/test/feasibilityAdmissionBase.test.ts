/** The person's base checkout beside an implementation admission: only its plan records are judged. */
import { afterEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import {
  implementationAdmission,
  implementationPrecheck,
} from "@makina/core/feasibilityAdmission.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import {
  feasibilityDirectories,
  fixture,
  RECORD_NOTE,
  RECORDS_REFUSAL,
  SLUG,
} from "./feasibilityFixtures.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

const STATUS_RECORD = `docs/plans/${SLUG}/STATUS.md`

test.each([
  {
    change: "an unstaged edit",
    path: STATUS_RECORD,
    prepare: (root: string) => writeFile(join(root, STATUS_RECORD), "edited\n"),
  },
  {
    change: "a staged edit",
    path: STATUS_RECORD,
    prepare: async (root: string) => {
      await writeFile(join(root, STATUS_RECORD), "edited\n")
      await gitOk(root, ["add", "--", STATUS_RECORD])
    },
  },
  {
    change: "an untracked file",
    path: RECORD_NOTE,
    prepare: (root: string) => writeFile(join(root, RECORD_NOTE), "note\n"),
  },
])("admission refuses $change under the plan records, naming its path", async (record) => {
  const { root, plan } = await fixture()
  await record.prepare(root)
  const before = await gitOk(root, ["status", "--porcelain"])
  const outcome = await implementationPrecheck(root, plan, parseFactoryConfig('base_branch="main"'))
  expect(outcome).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining(`${RECORDS_REFUSAL} in ${root} (${record.path})`),
    repairable: false,
  })
  expect(await gitOk(root, ["status", "--porcelain"])).toBe(before)
})

test("admission is not refused by the person's uncommitted changes outside the plan records, and keeps them as they are", async () => {
  const { root, plan } = await fixture()
  await writeFile(join(root, "unstaged.txt"), "one\n")
  await writeFile(join(root, "staged.txt"), "two\n")
  await commitAll(root, "test: tracked files the person edits")
  await writeFile(join(root, "unstaged.txt"), "edited one\n")
  await writeFile(join(root, "staged.txt"), "edited two\n")
  await gitOk(root, ["add", "--", "staged.txt"])
  await writeFile(join(root, "untracked.txt"), "three\n")
  const before = await gitOk(root, ["status", "--porcelain"])
  const outcome = await implementationAdmission(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    {
      modelGrammar: OPENCODE_MODEL_GRAMMAR,
      log: () => undefined,
    },
  )
  expect(outcome.kind).toBe("ready")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe(before)
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
})
