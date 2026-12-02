import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { verificationIssue } from "../src/planChecks.ts"
import { doneWhenProofIssues } from "../src/planDoneWhenProof.ts"
import type { Gate, Plan, Task } from "../src/types.ts"
import { taskFixture } from "./planFixture.ts"

/** A task whose Done when is `doneWhen`, proved by `checks`. */
function taskOf(doneWhen: string, checks: Gate[], id = "cases"): Task {
  return {
    ...taskFixture({
      file: `0101-${id}`,
      id,
      title: id,
      workstream: "0100",
      touches: [`src/${id}.rs`],
      body: "Implement and prove",
      doneWhen,
    }),
    checks,
  }
}

const CASES: Gate = {
  name: "cases",
  command: "cargo xtask integration receiver && cargo xtask integration lifecycle",
}
const PLAN = { toolchains: ["cargo", "git"] }

test("a Done when naming a command no approved check runs is refused, naming the command", () => {
  const task = taskOf(
    "`cases` exits 0; then the full `cargo xtask integration` reports every case passed.",
    [CASES],
  )
  expect(doneWhenProofIssues([task], PLAN)).toEqual([
    "task 'cases': the Done when names `cargo xtask integration`, which no approved check runs — declare the exact command as one of the task's checks (or as a PLAN.md check when it judges the combined tree), or name the check that proves it instead",
  ])
})

test("a whole check command, one step of it, a wrapped one and a check's name are proved", () => {
  const whole = taskOf(`\`${CASES.command}\` exits 0.`, [CASES])
  const step = taskOf("`cargo  xtask integration lifecycle` exits 0.", [CASES])
  const named = taskOf("`cases` exits 0.", [CASES])
  const wrapped = taskOf("`cargo clippy -p a -- -D warnings` reports nothing in `src/a.rs`.", [
    {
      name: "lint",
      command:
        "sh -c '! cargo clippy -p a --message-format=short -- -D warnings 2>&1 | grep src/a.rs'",
    },
  ])
  const substituted = taskOf("`cargo run -p tool staging` refuses.", [
    { name: "refusal", command: "out=$(cargo run -p tool staging 2>&1) || rc=1" },
  ])
  expect(doneWhenProofIssues([whole, step, named, wrapped, substituted], PLAN)).toEqual([])
})

test("options do not decide a proof, a further argument does", () => {
  const quiet: Gate = { name: "unit", command: "cargo test --quiet -p a session_tests" }
  expect(
    doneWhenProofIssues([taskOf("`cargo test -p a session_tests` passes.", [quiet])], PLAN),
  ).toEqual([])
  // The check runs one filter of the package; the Done when names the whole package.
  expect(doneWhenProofIssues([taskOf("`cargo test -p a` passes.", [quiet])], PLAN)).toEqual([
    expect.stringContaining("names `cargo test -p a`, which no approved check runs"),
  ])
})

test("a plan check, a setup check and a configured gate prove a command at their own tier", () => {
  const task = taskOf(
    "`cargo test --workspace`, `npm ci --prefix workers` and `cargo fmt --check` exit 0.",
    [CASES],
  )
  const plan = {
    toolchains: ["cargo", "npm"],
    checks: [{ name: "workspace", command: "cargo test --workspace" }],
    setupChecks: [{ name: "install", command: "npm ci --prefix workers" }],
  }
  expect(doneWhenProofIssues([task], plan)).toEqual([
    expect.stringContaining("names `cargo fmt --check`, which no approved check runs"),
  ])
  expect(
    doneWhenProofIssues([task], plan, [{ name: "format", command: "cargo fmt --check" }]),
  ).toEqual([])
})

test("another task's check proves nothing for this task", () => {
  const other = taskOf("`other` exits 0.", [{ name: "other", command: "cargo test -p other" }], "b")
  const task = taskOf("`cargo test -p other` exits 0.", [CASES])
  expect(doneWhenProofIssues([task, other], PLAN)).toEqual([
    expect.stringContaining("task 'cases': the Done when names `cargo test -p other`"),
  ])
})

test("a code span that is no command of a declared toolchain is not judged", () => {
  const task = taskOf(
    "`cases` exits 0, `cargo` builds, `src/cases.rs` exports `fn run()`, `bun test test/a.test.ts` passes and `Cargo.lock --locked` is unchanged.",
    [CASES],
  )
  expect(doneWhenProofIssues([task], PLAN)).toEqual([])
  // Quoted output of a program that is also a declared toolchain.
  const output = taskOf("`cases` prints `test result: ok. 4 passed`.", [CASES])
  expect(doneWhenProofIssues([output], { toolchains: ["cargo", "test"] })).toEqual([])
})

test("a task with no check of its own and a plan with no toolchains are not judged", () => {
  expect(doneWhenProofIssues([taskOf("`cargo test -p a` passes.", [])], PLAN)).toEqual([])
  expect(doneWhenProofIssues([taskOf("`cargo test -p a` passes.", [CASES])], {})).toEqual([])
})

test("each unproved command is named once, in one issue per task", () => {
  const task = taskOf("`git log -1` and `git log -1` and `cargo doc --no-deps` pass.", [CASES])
  expect(doneWhenProofIssues([task], PLAN)).toEqual([
    expect.stringContaining("names `git log -1`, `cargo doc --no-deps`, which"),
  ])
})

test("a pending task whose Done when names a command no approved check runs is refused before any worker", () => {
  const unproved = taskOf("`cases` exits 0 and `cargo test -p other` passes.", [CASES])
  const plan: Plan = {
    dir: "/repo/docs/plans/0001-cases",
    relPath: "docs/plans/0001-cases",
    slug: "0001-cases",
    dependsOn: [],
    status: "todo",
    scope: "Cases",
    architecture: "Cases",
    toolchains: ["cargo"],
    tasks: [unproved],
  }
  expect(verificationIssue(plan, parseFactoryConfig(""))).toContain(
    "task 'cases': the Done when names `cargo test -p other`, which no approved check runs",
  )
  const gates = '[[gates]]\nname = "other"\ncommand = "cargo test -p other"\n'
  expect(verificationIssue(plan, parseFactoryConfig(gates))).toBeUndefined()
  // A landed task is judged by nothing any more.
  const landed = { ...unproved, status: "done" as const, mergedAs: "abc" }
  const next = taskOf("`cases` exits 0.", [CASES], "next")
  expect(
    verificationIssue({ ...plan, tasks: [landed, next] }, parseFactoryConfig("")),
  ).toBeUndefined()
})
