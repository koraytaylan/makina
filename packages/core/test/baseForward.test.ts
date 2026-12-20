import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { forwardBase, heldPathsReason, staleMoveReason } from "../src/baseForward.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { currentBranch, revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { repositoryState } from "./deliveryFixtures.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const directories = scratchDirectories("makina-base-forward-")

/** The base branch of every fixture. */
const BASE = "main"
const ACTION = "merge test"

/** The most files the move of a fixture changes when a test asks for many. */
const MANY_FILES = 7

/** The files a fixture holds on `from`, each with one line of content. */
const FILES = ["a.txt", "b.txt", "c.txt", "d.txt"]

/** A base checkout at `from`, and `to`, a descendant of `from` built on a branch of its own. */
interface MoveFixture {
  readonly root: string
  readonly from: string
  readonly to: string
}

/** Write `content` as `path` under `root`, making its directory. */
async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), content)
}

/** Write each of `files` under `root` with `content`. */
async function writeAll(root: string, files: readonly string[], content: string): Promise<void> {
  await Promise.all(files.map((file) => write(root, file, `${file} ${content}\n`)))
}

/**
 * A repository on the base branch holding {@link FILES}, and a commit `to` on top of it that
 * changes `changed` (the files written, created or not), made on a side branch the checkout
 * leaves again, so the checkout is at `from` with `to` already in its object store.
 */
async function moveFixture(changed: readonly string[]): Promise<MoveFixture> {
  const root = await directories()
  await initTestRepository(root, BASE)
  await writeAll(root, FILES, "base")
  const from = await commitAll(root, "test: base")
  await gitOk(root, ["switch", "-q", "-c", "side"])
  await writeAll(root, changed, "moved")
  const to = await commitAll(root, "test: the move")
  await gitOk(root, ["switch", "-q", BASE])
  return { root, from, to }
}

/** Forward the fixture's base checkout from its own head to `to`. */
function forward(fixture: MoveFixture) {
  const { root, from, to } = fixture
  return forwardBase(root, { baseBranch: BASE, from, to })
}

/** Git's porcelain listing, including every untracked file, of `root`. */
function porcelain(root: string): Promise<string> {
  return gitOk(root, ["status", "--porcelain=v1", "--untracked-files=all"])
}

/** The refusal `forwardBase` answered, or a thrown error when it forwarded. */
async function refusalOf(fixture: MoveFixture): Promise<string> {
  const outcome = await forward(fixture)
  if (outcome.kind !== "refused") {
    throw new Error("expected a refusal, got a forward")
  }
  return outcome.reason
}

test("unstaged, staged and untracked changes elsewhere are exactly as they were after the forward", async () => {
  const fixture = await moveFixture(["a.txt"])
  const { root, to } = fixture
  await write(root, "b.txt", "b unstaged\n")
  await write(root, "c.txt", "c staged\n")
  await gitOk(root, ["add", "c.txt"])
  await write(root, "notes/new.txt", "untracked\n")
  const before = await porcelain(root)
  expect(before).toBe(" M b.txt\nM  c.txt\n?? notes/new.txt\n")
  expect(await forward(fixture)).toEqual({ kind: "forwarded", to })
  expect(await porcelain(root)).toBe(before)
  expect(await readFile(join(root, "b.txt"), "utf8")).toBe("b unstaged\n")
  expect(await readFile(join(root, "c.txt"), "utf8")).toBe("c staged\n")
  expect(await readFile(join(root, "notes/new.txt"), "utf8")).toBe("untracked\n")
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("c.txt\n")
  expect(await readFile(join(root, "a.txt"), "utf8")).toBe("a.txt moved\n")
  expect(await revParse(root, `refs/heads/${BASE}`)).toBe(to)
  expect(await revParse(root, "HEAD")).toBe(to)
  expect(await currentBranch(root)).toBe(BASE)
})

test("a quiet merge reports the verified forward even when Git prints no range", async () => {
  const fixture = await moveFixture(["a.txt", "e.txt"])
  await gitOk(fixture.root, ["config", `branch.${BASE}.mergeOptions`, "--quiet"])
  expect(await forward(fixture)).toEqual({ kind: "forwarded", to: fixture.to })
  expect(await revParse(fixture.root, "HEAD")).toBe(fixture.to)
  expect(await porcelain(fixture.root)).toBe("")
  expect(await readFile(join(fixture.root, "e.txt"), "utf8")).toBe("e.txt moved\n")
})

/** Each kind of uncommitted change in a file the move changes. */
const HOLDS: ReadonlyArray<{
  readonly title: string
  readonly changed: readonly string[]
  readonly hold: (root: string) => Promise<void>
}> = [
  {
    title: "an unstaged change",
    changed: ["a.txt"],
    hold: (root) => write(root, "a.txt", "a mine\n"),
  },
  {
    title: "a staged change",
    changed: ["a.txt"],
    hold: async (root) => {
      await write(root, "a.txt", "a mine\n")
      await gitOk(root, ["add", "a.txt"])
    },
  },
  {
    title: "an untracked file at a path the move adds",
    changed: ["a.txt", "added/new.txt"],
    hold: (root) => write(root, "added/new.txt", "mine\n"),
  },
]

for (const { title, changed, hold } of HOLDS) {
  test(`${title} in a file the move changes refuses it, names the file and changes nothing`, async () => {
    const fixture = await moveFixture(changed)
    await hold(fixture.root)
    const before = await repositoryState(fixture.root)
    const status = await porcelain(fixture.root)
    const reason = await refusalOf(fixture)
    expect(reason).toContain(`the base checkout ${fixture.root} has uncommitted changes in 1 file`)
    expect(reason).toContain(`the move to ${shortOid(fixture.to)} changes`)
    expect(reason).toEndWith("; nothing changed")
    expect(await repositoryState(fixture.root)).toBe(before)
    expect(await porcelain(fixture.root)).toBe(status)
    expect(await revParse(fixture.root, `refs/heads/${BASE}`)).toBe(fixture.from)
  })
}

for (const path of ["private", "private/notes.txt"]) {
  test(`the forward refuses to overwrite ignored ${path} and leaves the checkout intact`, async () => {
    const fixture = await moveFixture(["a.txt", "private"])
    const { root, from } = fixture
    await write(root, ".gitignore", "/private\n")
    await write(root, path, "mine\n")
    await gitOk(root, ["check-ignore", path])
    const before = await repositoryState(root)
    const reason = await refusalOf(fixture)
    expect(reason).toContain("private")
    expect(reason).toEndWith("; nothing changed")
    expect(await readFile(join(root, path), "utf8")).toBe("mine\n")
    expect(await repositoryState(root)).toBe(before)
    expect(await revParse(root, "HEAD")).toBe(from)
  })
}

test("held files past the first five are counted, not named, and nothing changes", async () => {
  const files = Array.from({ length: MANY_FILES }, (_unused, index) => `many/f${index}.txt`)
  const fixture = await moveFixture(files)
  await writeAll(fixture.root, files, "mine")
  const before = await repositoryState(fixture.root)
  const reason = await refusalOf(fixture)
  expect(reason).toContain(`uncommitted changes in ${MANY_FILES} files`)
  expect(reason).toContain(
    "many/f0.txt, many/f1.txt, many/f2.txt, many/f3.txt, many/f4.txt and 2 more paths",
  )
  expect(reason).not.toContain("many/f5.txt")
  expect(await repositoryState(fixture.root)).toBe(before)
})

test("heldPathsReason is undefined when no file the move changes holds a change", async () => {
  const fixture = await moveFixture(["a.txt"])
  await write(fixture.root, "b.txt", "mine\n")
  expect(await heldPathsReason(fixture.root, { baseBranch: BASE, ...fixture })).toBeUndefined()
})

test("a checkout on another branch is refused and left as it is", async () => {
  const fixture = await moveFixture(["a.txt"])
  await gitOk(fixture.root, ["switch", "-q", "-c", "elsewhere"])
  await write(fixture.root, "b.txt", "mine\n")
  const before = await repositoryState(fixture.root)
  expect(await refusalOf(fixture)).toBe(
    `the base checkout ${fixture.root} is on branch elsewhere, not ${BASE}; nothing changed`,
  )
  expect(await repositoryState(fixture.root)).toBe(before)
})

test("a detached checkout is refused and left as it is", async () => {
  const fixture = await moveFixture(["a.txt"])
  await gitOk(fixture.root, ["checkout", "-q", "--detach"])
  const before = await repositoryState(fixture.root)
  expect(await refusalOf(fixture)).toBe(
    `the base checkout ${fixture.root} is on a detached HEAD, not ${BASE}; nothing changed`,
  )
  expect(await repositoryState(fixture.root)).toBe(before)
})

test("a base checkout at another commit than the one judged is refused and left as it is", async () => {
  const fixture = await moveFixture(["a.txt"])
  await write(fixture.root, "d.txt", "later\n")
  const later = await commitAll(fixture.root, "test: a later commit")
  const before = await repositoryState(fixture.root)
  expect(await refusalOf(fixture)).toBe(
    `${BASE} moved from ${shortOid(fixture.from)} to ${shortOid(later)} in the base checkout ${fixture.root}; nothing changed`,
  )
  expect(await repositoryState(fixture.root)).toBe(before)
})

test("a commit that does not descend from the judged one is refused with Git's reason and changes nothing", async () => {
  const fixture = await moveFixture(["a.txt"])
  await gitOk(fixture.root, ["switch", "-q", "--orphan", "unrelated"])
  await write(fixture.root, "z.txt", "unrelated\n")
  const unrelated = await commitAll(fixture.root, "test: unrelated")
  await gitOk(fixture.root, ["switch", "-q", BASE])
  await write(fixture.root, "b.txt", "mine\n")
  const before = await repositoryState(fixture.root)
  const reason = await refusalOf({ ...fixture, to: unrelated })
  expect(reason).toStartWith(`the fast-forward to ${shortOid(unrelated)} was refused: `)
  expect(reason).toEndWith("; nothing changed")
  expect(await repositoryState(fixture.root)).toBe(before)
})

test("another checkout at the same target is never taken as evidence for a rollback", async () => {
  const { root, from, to } = await moveFixture(["a.txt"])
  await gitOk(root, ["switch", "-q", "-c", "elsewhere"])
  await gitOk(root, ["merge", "--ff-only", to], { reflogAction: ACTION })
  await gitOk(root, ["switch", "-q", "side"])
  const before = await repositoryState(root)
  await expect(staleMoveReason(root, { baseBranch: BASE, from, to }, ACTION)).rejects.toThrow(
    `is on branch side at ${shortOid(to)}. The move could not be verified and no rollback was attempted`,
  )
  expect(await repositoryState(root)).toBe(before)
})

test("a move that started on another commit is undone and refused", async () => {
  const { root, from, to } = await moveFixture(["a.txt"])
  // The merge ran at `from`; the judgement it is compared with was made for another commit.
  await gitOk(root, ["merge", "--ff-only", "--no-stat", to], { reflogAction: ACTION })
  const judged = await revParse(root, "ORIG_HEAD")
  expect(judged).toBe(from)
  expect(await staleMoveReason(root, { from: to, to, baseBranch: BASE }, ACTION)).toBe(
    `the base checkout ${root} was at ${shortOid(from)} on branch ${BASE} when it was moved, not at the ${shortOid(to)} of ${BASE} that was judged, so the move was undone; nothing changed`,
  )
  expect(await revParse(root, "HEAD")).toBe(from)
  expect(await revParse(root, `refs/heads/${BASE}`)).toBe(from)
  expect(await porcelain(root)).toBe("")
})

test("a move that started on another branch is undone and refused, and that branch is put back", async () => {
  const { root, from, to } = await moveFixture(["a.txt"])
  await gitOk(root, ["switch", "-q", "-c", "elsewhere"])
  await gitOk(root, ["merge", "--ff-only", "--no-stat", to], { reflogAction: ACTION })
  expect(await staleMoveReason(root, { from, to, baseBranch: BASE }, ACTION)).toBe(
    `the base checkout ${root} was at ${shortOid(from)} on branch elsewhere when it was moved, not at the ${shortOid(from)} of ${BASE} that was judged, so the move was undone; nothing changed`,
  )
  expect(await revParse(root, "refs/heads/elsewhere")).toBe(from)
  expect(await revParse(root, `refs/heads/${BASE}`)).toBe(from)
})

test("merging an ancestor never reports a forward or rolls the base back", async () => {
  const { root, from, to } = await moveFixture(["a.txt"])
  await gitOk(root, ["merge", "--ff-only", to])
  const before = await repositoryState(root)
  expect(await refusalOf({ root, from: to, to: from })).toContain(
    `already contains ${shortOid(from)}`,
  )
  expect(await repositoryState(root)).toBe(before)
})

test("a no-op forward returns moved without inspecting stale ORIG_HEAD", async () => {
  const { root, from } = await moveFixture(["a.txt"])
  const before = await repositoryState(root)
  expect(await forwardBase(root, { baseBranch: BASE, from, to: from })).toEqual({
    kind: "forwarded",
    to: from,
  })
  expect(await repositoryState(root)).toBe(before)
})

test("a stale move undone with staged unrelated changes preserves what was staged", async () => {
  const { root, from, to } = await moveFixture(["a.txt"])
  await write(root, "staged.txt", "staged\n")
  await gitOk(root, ["add", "staged.txt"])
  await write(root, "staged.txt", "unstaged\n")
  await gitOk(root, ["merge", "--ff-only", "--no-stat", to], { reflogAction: ACTION })
  expect(await staleMoveReason(root, { from: to, to, baseBranch: BASE }, ACTION)).toStartWith(
    `the base checkout ${root} was at ${shortOid(from)}`,
  )
  expect(await revParse(root, "HEAD")).toBe(from)
  expect(await gitOk(root, ["show", ":staged.txt"])).toBe("staged\n")
  expect(await readFile(join(root, "staged.txt"), "utf8")).toBe("unstaged\n")
})
