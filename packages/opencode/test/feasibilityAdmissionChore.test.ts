/** Admission holds a pending chore to the exact-file rules alone, and a pending task to the size bounds too. */
import { afterEach, expect, test } from "bun:test"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { implementationPrecheck } from "@makina/core/feasibilityAdmission.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { feasibilityDirectories, fixture } from "./feasibilityFixtures.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

const CROWDED_TOUCHES = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `src/${name}.ts`)
/** Characters of a task body past the 8,000 a junior task is held to. */
const LONG_BODY_CHARACTERS = 9000

test("admission holds a pending chore to no size bound, and a pending task to both", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const crowded = (kind: "task" | "chore") => ({
    ...plan,
    tasks: plan.tasks.map((task) => ({
      ...task,
      kind,
      touches: CROWDED_TOUCHES,
      body: "x".repeat(LONG_BODY_CHARACTERS),
    })),
  })
  expect((await implementationPrecheck(root, crowded("chore"), config)).kind).toBe("proceed")
  expect(await implementationPrecheck(root, crowded("task"), config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("claims 7 touches — more than 6"),
    repairable: true,
  })
  expect(await implementationPrecheck(root, crowded("task"), config)).toMatchObject({
    reason: expect.stringContaining("body is 9000 characters — more than 8000"),
  })
})

test("admission still refuses a pending chore whose touch is a pattern or an existing directory", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig('base_branch="main"')
  const touching = (touch: string) => ({
    ...plan,
    tasks: plan.tasks.map((task) => ({ ...task, kind: "chore" as const, touches: [touch] })),
  })
  expect(await implementationPrecheck(root, touching("src/*.ts"), config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("touch 'src/*.ts' is not one exact file"),
  })
  expect(await implementationPrecheck(root, touching("docs"), config)).toMatchObject({
    kind: "refused",
    reason: expect.stringContaining("touch 'docs' is an existing directory"),
  })
})
