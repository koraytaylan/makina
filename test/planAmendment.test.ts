import { afterAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import type { FactoryDeps } from "../src/factoryContext.ts"
import { gitOk, revParse } from "../src/git.ts"
import {
  findingTouchesPlanRecord,
  protectedFindingsTitle,
  protectedRecordBlock,
} from "../src/planAmendment.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Checkpoint, IntegrationProgress, Plan } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"

const PLAN = "docs/plans/01-x"
const CHECKOUT = "/runs/01-x/wt/plan"
/** Untracked user work present in the integration checkout before the escalation. */
const PRE_ESCALATION_EDIT = "pre-escalation.txt"
/** The amendment architect's smuggled implementation edit outside the plan record. */
const SMUGGLED_EDIT = "smuggled.ts"

const repositories: string[] = []

afterAll(async () => {
  await removeFixtures(repositories.splice(0))
})

test.each([
  { file: `${PLAN}/PLAN.md`, expected: true },
  { file: `${PLAN}/tasks/0101-a.md:12-20`, expected: true },
  { file: `./${PLAN}/ARCHITECTURE.md:4:2`, expected: true },
  { file: ` docs\\plans\\01-x\\PLAN.md `, expected: true },
  { file: `docs//plans/01-x/PLAN.md`, expected: true },
  { file: PLAN, expected: true },
  { file: `${CHECKOUT}/${PLAN}/PLAN.md:3`, expected: true },
  { file: `${PLAN}y/PLAN.md`, expected: false },
  { file: `${PLAN}-follow-up/NOTES.md`, expected: false },
  { file: "src/x.ts:2", expected: false },
  { file: `/elsewhere/${PLAN}/PLAN.md`, expected: false },
  { file: undefined, expected: false },
])("a finding on $file is protected only inside the plan record", ({ file, expected }) => {
  expect(findingTouchesPlanRecord({ title: "t", severity: "major", file }, PLAN, CHECKOUT)).toBe(
    expected,
  )
})

test("a note that cites a plan criterion never makes a source finding protected", () => {
  expect(
    findingTouchesPlanRecord(
      {
        title: "behavior misses the criterion",
        severity: "major",
        file: "src/x.ts:4",
        note: `see ${PLAN}/PLAN.md "Done when"`,
      },
      PLAN,
    ),
  ).toBe(false)
})

test("a lone protected finding keeps its own title in host detail", () => {
  expect(
    protectedFindingsTitle([{ title: "criterion", severity: "minor", file: `${PLAN}/PLAN.md` }]),
  ).toBe("criterion")
})

test("several protected findings are counted and listed by title in host detail", () => {
  expect(
    protectedFindingsTitle([
      { title: "a", severity: "minor", file: `${PLAN}/PLAN.md`, note: "na", fix: "fa" },
      { title: "b", file: `${PLAN}/PLAN.md` },
      { title: "c", severity: "blocker", file: `${PLAN}/STATUS.md`, note: "nc", fix: "fc" },
    ]),
  ).toBe("3 protected plan-record findings: a; b; c")
})

/** A committed plan record whose approved revision carries an owner authorization record. */
async function authorizedCheckout(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-plan-amendment-"))
  repositories.push(root)
  await mkdir(join(root, PLAN), { recursive: true })
  // Host run state lives under the ignored .makina/ directory, as in a real checkout.
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, PLAN, "PLAN.md"), "# Plan\n")
  await writeFile(join(root, PLAN, "AUTHORIZATION.md"), "The owner authorizes amendments.\n")
  await gitOk(root, ["init", "--quiet", "--initial-branch=plan/01-x"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["config", "commit.gpgsign", "false"])
  await gitOk(root, ["add", "-A"])
  await gitOk(root, ["commit", "--quiet", "-m", "chore: approved plan"])
  return root
}

/** A host session API whose one architect turn runs `edit` in the checkout before replying. */
function architectApi(worktree: string, edit: () => Promise<void>): SessionApi {
  const turns: unknown[] = []
  return {
    create: () => Promise.resolve({ id: "architect" }),
    get: () => Promise.resolve({ location: { directory: worktree } }),
    move: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    remove: () => Promise.reject(new Error("must retain transcripts")),
    prompt: async (input) => {
      turns.push({ id: input.id, type: "user", content: [{ type: "text", text: input.text }] })
      await edit()
      turns.push({
        id: `${input.id}-reply`,
        type: "assistant",
        content: [{ type: "text", text: "Amended." }],
      })
      return { id: input.id }
    },
    wait: () => Promise.resolve(),
    context: () => Promise.resolve(turns),
    synthetic: () => Promise.resolve(),
    update: () => Promise.resolve(),
    interrupt: () => Promise.resolve(),
  }
}

test("an architect edit outside the record over a dirty pre-escalation checkout fails closed untouched", async () => {
  const root = await authorizedCheckout()
  const approved = await revParse(root, "HEAD")
  await writeFile(join(root, PRE_ESCALATION_EDIT), "user work\n")
  const config = parseFactoryConfig('base_branch = "main"\n')
  config.models.architect = "provider/architect"
  const logs: string[] = []
  const deps: FactoryDeps = {
    api: architectApi(root, () => writeFile(join(root, SMUGGLED_EDIT), "export {}\n")),
    root,
    plan: { slug: "01-x", relPath: PLAN, tasks: [] } as unknown as Plan,
    config,
    invokingSessionID: "main",
    log: (line) => logs.push(line),
  }
  const progress: IntegrationProgress = { rounds: 1, stalled: 0 }
  const checkpoint = {
    slug: "01-x",
    base: approved,
    planApproved: approved,
    tasks: {},
    integration: progress,
  } as unknown as Checkpoint
  const failure = await protectedRecordBlock({
    deps,
    checkpoint,
    integrationWorktree: root,
    round: 1,
    blocking: [{ title: "criterion is wrong", severity: "blocker", file: `${PLAN}/PLAN.md` }],
    progress,
  }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).name).toBe("PlanAmendmentBoundaryError")
  expect((failure as Error).message).toContain(
    `changed paths outside the plan record: ${PRE_ESCALATION_EDIT}, ${SMUGGLED_EDIT}`,
  )
  expect((failure as Error).message).toContain("left for stopped-run recovery")
  // The boundary violation keeps the one escalation spent, and nothing was restored or committed.
  expect(progress.amendmentAttempts).toBe(1)
  expect(await revParse(root, "HEAD")).toBe(approved)
  expect(await readFile(join(root, PRE_ESCALATION_EDIT), "utf8")).toBe("user work\n")
  expect(await readFile(join(root, SMUGGLED_EDIT), "utf8")).toBe("export {}\n")
})
