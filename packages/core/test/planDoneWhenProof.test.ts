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

test("Cargo quiet output preserves a proof, a further argument narrows it", () => {
  const quiet: Gate = { name: "unit", command: "cargo test --quiet -p a session_tests" }
  expect(
    doneWhenProofIssues([taskOf("`cargo test -p a session_tests` passes.", [quiet])], PLAN),
  ).toEqual([])
  // The check runs one filter of the package; the Done when names the whole package.
  expect(doneWhenProofIssues([taskOf("`cargo test -p a` passes.", [quiet])], PLAN)).toEqual([
    expect.stringContaining("names `cargo test -p a`, which no approved check runs"),
  ])
})

test.each([
  "cargo test",
  "cargo test --no-run",
  "cargo test --lib",
  "cargo test --package=api",
  "cargo test --workspace --no-run",
  "cargo test --workspace --lib",
  "cargo test --workspace --package=api",
  "cargo test --workspace > log --lib",
  "cargo test --workspace -- --list",
  "echo cargo test --workspace",
  "echo $(pwd) cargo test --workspace",
  "echo '$(cargo test --workspace)'",
  "command -v cargo test --workspace",
  "printf '%s' 'ok; cargo test --workspace'",
  'echo "ok && cargo test --workspace"',
  "true # ok; cargo test --workspace",
  "sh -c 'echo cargo test --workspace'",
  "env CI=true echo cargo test --workspace",
  "cargo test --lib && echo cargo test --workspace",
  "cargo 'test --workspace'",
  "cargo test --workspace ''",
  "cargo test --workspace '",
])("a workspace test is unproved by %s", (command) => {
  const task = taskOf("`cargo test --workspace` passes.", [{ name: "tests", command }])
  const before = structuredClone(task)
  expect(doneWhenProofIssues([task], PLAN)).toEqual([
    expect.stringContaining("names `cargo test --workspace`, which no approved check runs"),
  ])
  expect(task).toEqual(before)
})

test.each([
  ["cargo test --locked", "cargo test"],
  ["cargo test --package=api", "cargo test --package=cli"],
  ["cargo test", "cargo test --lib"],
  ["cargo test", "echo cargo test"],
  ["cargo test --workspace", "echo cargo test"],
  ["cargo test && cargo fmt", "cargo test || cargo fmt"],
  ["cargo test", "cargo test -- --ignored"],
  ["cargo test --", "cargo test -- -q"],
  ["cargo xtask integration", "cargo xtask integration -q"],
  ["cargo test 'a  b'", "cargo test 'a b'"],
  ["git log -1", "git log -2"],
  ["git diff", "git diff --quiet"],
])("%s keeps every semantic argument when compared with %s", (named, command) => {
  const task = taskOf(`\`${named}\` passes.`, [{ name: "proof", command }])
  const before = structuredClone(task)
  expect(doneWhenProofIssues([task], PLAN)).toEqual([
    expect.stringContaining(`names \`${named}\`, which no approved check runs`),
  ])
  expect(task).toEqual(before)
})

test.each([
  "CI=true cargo test -q --workspace",
  "cd src && env -i CI=true timeout 60s cargo test --workspace 2>&1",
  "sh -c 'cargo test --workspace | tee log'",
  'bash -lc "cargo test --workspace"',
  'out="$(cargo test --workspace 2>&1)" || rc=1',
  "out=$(cargo test --workspace 2>&1) || rc=1",
  'cargo "test" --workspace # run the whole workspace',
])("a workspace test is proved by %s", (command) => {
  const task = taskOf("`cargo test --workspace` passes.", [{ name: "tests", command }])
  expect(doneWhenProofIssues([task], PLAN)).toEqual([])
})

test.each([
  "if bun test; then echo pass; else exit 1; fi",
  "if true; then bun test; fi",
  "if false; then true; elif bun test; then echo pass; fi",
  "if false; then true; else bun test; fi",
  "while bun test; do break; done",
  "until bun test; do break; done",
  "for path in input; do bun test; done",
  "{ bun test; }",
  "if ! CI=true bun test; then exit 1; fi",
  "sh -c 'if bun test; then echo pass; else exit 1; fi'",
])("a command inside shell control syntax is proved by %s", (command) => {
  const task = taskOf("`bun test` passes.", [{ name: "tests", command }])
  expect(doneWhenProofIssues([task], { toolchains: ["bun"] })).toEqual([])
})

test.each([
  "if bun test focused.test.ts; then echo pass; else exit 1; fi",
  "if echo bun test; then echo pass; else exit 1; fi",
  "if true; then echo 'bun test'; fi",
  "if true; then command -v bun test; fi",
  "if true; then 'if' bun test; fi",
  "env if bun test",
  "command then bun test",
])("a command inside shell control syntax is unproved by %s", (command) => {
  const task = taskOf("`bun test` passes.", [{ name: "tests", command }])
  const before = structuredClone(task)
  expect(doneWhenProofIssues([task], { toolchains: ["bun"] })).toEqual([
    expect.stringContaining("names `bun test`, which no approved check runs"),
  ])
  expect(task).toEqual(before)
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
  const conditional = gates.replace(
    "cargo test -p other",
    "if cargo test -p other; then echo pass; else exit 1; fi",
  )
  expect(verificationIssue(plan, parseFactoryConfig(conditional))).toBeUndefined()
  // A landed task is judged by nothing any more.
  const landed = { ...unproved, status: "done" as const, mergedAs: "abc" }
  const next = taskOf("`cases` exits 0.", [CASES], "next")
  expect(
    verificationIssue({ ...plan, tasks: [landed, next] }, parseFactoryConfig("")),
  ).toBeUndefined()
})
