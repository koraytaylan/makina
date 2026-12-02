import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutSnapshot } from "../src/checkoutSnapshot.ts"
import {
  applicableConstraints,
  executionIssue,
  planRecordPrefix,
} from "../src/executionContract.ts"
import { parseExecutionChecks } from "../src/executionParse.ts"
import { gitOk } from "../src/git.ts"
import { pendingTasks } from "../src/planChecks.ts"
import { repairSnapshot } from "../src/repairSnapshot.ts"
import { removeFixtures } from "./execution.ts"
import {
  executionChecks,
  fixture,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  REGULAR_FILE_MODE,
  REL,
  snapshotRepository,
} from "./lifecycleFixtures.ts"
import { required } from "./required.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("checkout snapshots never run configured diff programs and see edits textconv would hide", async () => {
  const repository = await snapshotRepository()
  const marker = join(repository, "..", "diff-program-ran")
  const program = `sh -c 'printf ran > "${marker}"; echo constant' --`
  await mkdir(join(repository, ".git/info"), { recursive: true })
  await writeFile(join(repository, ".git/info/attributes"), "tracked.txt diff=constant\n")
  await gitOk(repository, ["config", "diff.constant.textconv", program])
  await gitOk(repository, ["config", "diff.external", program])
  await writeFile(join(repository, "tracked.txt"), "first edit\n")
  const first = await checkoutSnapshot(repository)
  await writeFile(join(repository, "tracked.txt"), "second edit\n")
  expect(await checkoutSnapshot(repository)).not.toBe(first)
  await gitOk(repository, ["add", "tracked.txt"])
  const staged = await checkoutSnapshot(repository)
  await writeFile(join(repository, "tracked.txt"), "third edit\n")
  await gitOk(repository, ["add", "tracked.txt"])
  expect(await checkoutSnapshot(repository)).not.toBe(staged)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("repair snapshots never run configured diff programs and see edits textconv would hide", async () => {
  const repository = await snapshotRepository()
  const marker = join(repository, "..", "diff-program-ran")
  const program = `sh -c 'printf ran > "${marker}"; echo constant' --`
  await mkdir(join(repository, ".git/info"), { recursive: true })
  await writeFile(join(repository, ".git/info/attributes"), "tracked.txt diff=constant\n")
  await gitOk(repository, ["config", "diff.constant.textconv", program])
  await gitOk(repository, ["config", "diff.external", program])
  await writeFile(join(repository, "tracked.txt"), "first edit\n")
  const first = await repairSnapshot(repository)
  expect(await repairSnapshot(repository)).toBe(first)
  await writeFile(join(repository, "tracked.txt"), "second edit\n")
  const unstaged = await repairSnapshot(repository)
  expect(unstaged).not.toBe(first)
  await gitOk(repository, ["add", "tracked.txt"])
  expect(await repairSnapshot(repository)).not.toBe(unstaged)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("repair snapshots frame protected records, including ignored and missing ones", async () => {
  const repository = await snapshotRepository()
  await writeFile(join(repository, ".gitignore"), ".makina/\n")
  await mkdir(join(repository, ".makina/factory/0001-plan"), { recursive: true })
  await writeFile(join(repository, ".makina/factory.toml"), 'base_branch = "main"\n')
  await writeFile(join(repository, ".makina/factory/0001-plan/state.json"), "{}")
  const present = await repairSnapshot(repository)
  await writeFile(join(repository, ".makina/factory/0001-plan/state.json"), '{"phase":"x"}')
  const edited = await repairSnapshot(repository)
  expect(edited).not.toBe(present)
  await rm(join(repository, ".makina/factory/0001-plan/state.json"))
  const missing = await repairSnapshot(repository)
  expect(missing).not.toBe(edited)
  expect(await repairSnapshot(repository)).toBe(missing)
  // Bytes moved between adjacent untracked files cannot reproduce the digest.
  await writeFile(join(repository, "a.txt"), "ab")
  await writeFile(join(repository, "b.txt"), "")
  const split = await repairSnapshot(repository)
  await writeFile(join(repository, "a.txt"), "a")
  await writeFile(join(repository, "b.txt"), "b")
  expect(await repairSnapshot(repository)).not.toBe(split)
})

test("checkout snapshots frame untracked records so shifted bytes cannot alias", async () => {
  const repository = await snapshotRepository()
  const mode = 0o644
  const write = async (path: string, text: string) => {
    await writeFile(join(repository, path), text)
    await chmod(join(repository, path), mode)
  }
  // Unframed, moving b's record header between the two files' bytes left the stream unchanged.
  const header = `["b",${REGULAR_FILE_MODE}]`
  await write("a", "")
  await write("b", `${header}payload`)
  const leading = await checkoutSnapshot(repository)
  await write("a", header)
  await write("b", "payload")
  expect(await checkoutSnapshot(repository)).not.toBe(leading)
})

test("checkout snapshots fold in untracked nested repositories instead of throwing", async () => {
  const repository = await snapshotRepository()
  const nested = join(repository, "nested")
  await mkdir(nested)
  await gitOk(nested, ["init", "-q", "-b", "main"])
  await writeFile(join(nested, "inner.txt"), "one\n")
  const unborn = await checkoutSnapshot(repository)
  await writeFile(join(nested, "inner.txt"), "two\n")
  const edited = await checkoutSnapshot(repository)
  expect(edited).not.toBe(unborn)
  await gitOk(nested, ["add", "inner.txt"])
  expect(await checkoutSnapshot(repository)).not.toBe(edited)
  expect(await checkoutSnapshot(repository)).toBe(await checkoutSnapshot(repository))
})

test("pending selection and applicable constraints share one definition", async () => {
  const { plan } = await fixture()
  const done = plan.tasks.map((task) => {
    if (task.id === "bootstrap") {
      return { ...task, status: "done" as const }
    }
    return task
  })
  expect(pendingTasks({ tasks: done }).map((task) => task.id)).toEqual(["consumer"])
  const proof = { name: "proof", command: "git diff --check", scope: "task" as const }
  const constraint = (task: string) => ({ task, name: task, sources: ["x"], checks: [proof] })
  const grouped = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[1],
      "plan executionChecks 1",
    ),
    tasks: ["bootstrap", "consumer"],
    constraints: [constraint("bootstrap"), constraint("consumer"), constraint("other")],
  }
  expect(
    applicableConstraints(grouped, new Set(["consumer", "other"])).map((entry) => entry.task),
  ).toEqual(["consumer"])
  const integration = {
    ...required(
      required(plan.executionChecks, "plan executionChecks")[2],
      "plan executionChecks 2",
    ),
    constraints: [constraint("$integration"), constraint("consumer")],
  }
  expect(
    applicableConstraints(integration, new Set(["consumer"])).map((entry) => entry.task),
  ).toEqual(["$integration"])
})

test("misspelled execution keys block readiness while the plan still loads", async () => {
  const { plan } = await fixture()
  const raw = executionChecks()
  const misspelled = required(
    parseExecutionChecks([
      raw[0],
      {
        ...raw[1],
        constraint: [{ task: "consumer", name: "typo", sources: ["x"], checks: [] }],
        fixtures: [{ ...required(raw[1], "raw 1").fixtures[0], mode: "copy" }],
      },
      raw[2],
    ]),
    "parseExecutionChecks raw 0 raw 1 constraint task consumer name typo sources x checks fixtures raw 1 fixtures 0 mode copy raw 2",
  )
  const issue = executionIssue({ ...plan, executionChecks: misspelled })
  expect(issue).toContain("execution_checks[1].constraint")
  expect(issue).toContain("execution_checks[1].fixtures[0].mode")
  const singular = required(
    parseExecutionChecks([
      raw[0],
      { ...raw[1], fixture: required(raw[1], "raw 1").fixtures },
      raw[2],
    ]),
    "parseExecutionChecks raw 0 raw 1 fixture raw 1 fixtures raw 2",
  )
  expect(executionIssue({ ...plan, executionChecks: singular })).toContain(
    "execution_checks[1].fixture",
  )
  expect(() => parseExecutionChecks([raw[0], { ...raw[1], name: "" }])).toThrow(
    "execution_checks[1] needs a non-empty name",
  )
  expect(() => parseExecutionChecks([{ ...raw[0], role: "reviewer" }])).toThrow(
    "execution_checks[0]: execution check role",
  )
  expect(() =>
    parseExecutionChecks([{ ...raw[0], actions: [{ name: "x", command: "" }] }]),
  ).toThrow("execution_checks[0].actions[0] needs a non-empty command")
})

test("integration witnesses cannot claim copy authority or seed gated-only targets", async () => {
  const { plan } = await fixture()
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const route = (check: typeof integration) => ({
    ...plan,
    executionChecks: [
      required(bootstrap, "bootstrap"),
      required(consumer, "consumer"),
      required(check, "check"),
    ],
  })
  expect(
    executionIssue(route({ ...required(integration, "integration"), operations: ["edit"] })),
  ).toBeUndefined()
  expect(
    executionIssue(
      route({ ...required(integration, "integration"), operations: ["edit", "copy"] }),
    ),
  ).toContain("cannot claim copy/shell operations")
  expect(
    executionIssue(
      route({ ...required(integration, "integration"), operations: ["edit", "copy"] }),
    ),
  ).toContain("declare operations: [edit] or omit them")
  const seeded = {
    ...required(integration, "integration"),
    fixtures: [{ source: `${REL}/execution/probe.ts`, target: "legacy/only.ts" }],
  }
  const owner = {
    ...required(plan.tasks[1], "plan tasks 1"),
    id: "legacy",
    touches: ["legacy/only.ts"],
  }
  expect(
    executionIssue({ ...route(seeded), tasks: [...plan.tasks, { ...owner, gated: true }] }),
  ).toContain("fixture must use approved")
  expect(
    executionIssue({ ...route(seeded), tasks: [...plan.tasks, { ...owner, status: "done" }] }),
  ).toBeUndefined()
})

test("fixture sources come from the plan record's execution directory wherever the plan lives", async () => {
  const { root, plan } = await fixture()
  expect(await planRecordPrefix(root, plan)).toBe(`${REL}/`)
  await expect(planRecordPrefix(root, { dir: root })).rejects.toThrow("inside the checkout")
  await expect(planRecordPrefix(join(root, REL), { dir: root })).rejects.toThrow(
    "inside the checkout",
  )
  const [bootstrap, consumer, integration] = required(plan.executionChecks, "plan executionChecks")
  const outside = {
    ...required(consumer, "consumer"),
    fixtures: [{ source: `${REL}/install.ts`, target: "tests/consumer.test.ts" }],
  }
  expect(
    executionIssue({
      ...plan,
      executionChecks: [
        required(bootstrap, "bootstrap"),
        outside,
        required(integration, "integration"),
      ],
    }),
  ).toContain(`approved ${REL}/execution/ sources`)
  const custom = "plans/custom/"
  const relocated = required(plan.executionChecks, "plan executionChecks").map((check) => ({
    ...check,
    fixtures: check.fixtures?.map((entry) => ({
      ...entry,
      source: entry.source.replace(`${REL}/`, custom),
    })),
  }))
  expect(executionIssue({ ...plan, executionChecks: relocated }, custom)).toBeUndefined()
  expect(executionIssue({ ...plan, executionChecks: relocated })).toContain("fixture must use")
})
