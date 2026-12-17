import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { fetchRemoteCommit, pushCommit, remoteFetchUrl, remotePushUrl } from "../src/gitRemote.ts"
import { PushRejectedError } from "../src/pushRejectedError.ts"
import { commitChange, foreignCommit, remoteFixture, remoteRef } from "./gitRemoteFixtures.ts"

const MAIN = "refs/heads/main"

test("a remote's fetch and push URLs are read from its configuration", async () => {
  const { root, remote } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", remote])
  await gitOk(root, ["remote", "set-url", "--push", "origin", `${remote}-push`])
  expect(await remoteFetchUrl(root, "origin")).toBe(remote)
  expect(await remotePushUrl(root, "origin")).toBe(`${remote}-push`)
})

test("a remote that is not configured is refused by name", async () => {
  const { root } = await remoteFixture()
  await expect(remoteFetchUrl(root, "upstream")).rejects.toThrow(
    `refused: the repository at ${root} has no remote named upstream`,
  )
  await expect(remotePushUrl(root, "--all")).rejects.toThrow(
    'refused: "--all" is not a remote name',
  )
})

test("a push creates the branch on the remote", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "plan/one" })
  expect(await remoteRef(fixture, "refs/heads/plan/one")).toBe(fixture.base)
})

test("a push from an expected commit cannot create a missing branch or restore a rewound branch", async () => {
  const fixture = await remoteFixture()
  const { root, remote: url, base } = fixture
  const expected = await commitChange(root, "delivered")
  const commit = await commitChange(root, "answer")
  const target = { url, branch: "main", commit, expected }
  await expect(pushCommit(root, target)).rejects.toThrow("no longer at")
  expect(await remoteRef(fixture, MAIN)).toBe("")
  await pushCommit(root, { url, branch: target.branch, commit: base })
  await expect(pushCommit(root, target)).rejects.toThrow("no longer at")
  expect(await remoteRef(fixture, MAIN)).toBe(base)
})

test("an exact expected commit still permits only a fast-forward", async () => {
  const fixture = await remoteFixture()
  const { root, remote: url, base } = fixture
  const next = await commitChange(root, "delivered")
  const target = { url, branch: "main" }
  await pushCommit(root, { ...target, commit: base })
  await pushCommit(root, { ...target, commit: next, expected: base })
  await expect(pushCommit(root, { ...target, commit: base, expected: next })).rejects.toThrow(
    "not a fast-forward",
  )
  expect(await remoteRef(fixture, MAIN)).toBe(next)
})

test.each(["replacement", "graft"])(
  "a local %s cannot turn a divergent push with the expected head into a fast-forward",
  async (kind) => {
    const fixture = await remoteFixture()
    const { root, remote: url, base } = fixture
    const delivered = await commitChange(root, "delivered")
    await pushCommit(root, { url, branch: "main", commit: delivered })
    await gitOk(root, ["checkout", "--detach", base])
    const mine = await commitChange(root, "mine")
    if (kind === "replacement") {
      await gitOk(root, ["replace", "--graft", mine, delivered])
    } else {
      const info = join(root, ".git", "info")
      await mkdir(info, { recursive: true })
      await writeFile(join(info, "grafts"), `${mine} ${delivered}\n`)
    }
    await expect(
      pushCommit(root, { url, branch: "main", commit: mine, expected: delivered }),
    ).rejects.toThrow("not a fast-forward")
    expect(await remoteRef(fixture, MAIN)).toBe(delivered)
  },
)

test("a push fast-forwards the remote branch, and pushing the same commit again changes nothing", async () => {
  const fixture = await remoteFixture()
  const target = { url: fixture.remote, branch: "main" }
  await pushCommit(fixture.root, { ...target, commit: fixture.base })
  const next = await commitChange(fixture.root, "next")
  await pushCommit(fixture.root, { ...target, commit: next })
  await pushCommit(fixture.root, { ...target, commit: next })
  expect(await remoteRef(fixture, MAIN)).toBe(next)
})

test("a push the remote branch has diverged from is rejected and leaves the remote unchanged", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  const foreign = await foreignCommit(fixture, { branch: "main", ref: MAIN, name: "foreign" })
  const mine = await commitChange(fixture.root, "mine")
  const push = pushCommit(fixture.root, { url: fixture.remote, commit: mine, branch: "main" })
  await expect(push).rejects.toBeInstanceOf(PushRejectedError)
  await expect(push).rejects.toThrow(
    `the branch main on ${fixture.remote} holds commits makina did not make`,
  )
  expect(await remoteRef(fixture, MAIN)).toBe(foreign)
})

test("a push is rejected as not a fast-forward even when this repository already has the remote's commits", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  const foreign = await foreignCommit(fixture, { branch: "main", ref: MAIN, name: "foreign" })
  await fetchRemoteCommit(fixture.root, fixture.remote, MAIN)
  const mine = await commitChange(fixture.root, "mine")
  const push = pushCommit(fixture.root, { url: fixture.remote, commit: mine, branch: "main" })
  await expect(push).rejects.toBeInstanceOf(PushRejectedError)
  expect(await remoteRef(fixture, MAIN)).toBe(foreign)
})

test("a fetch answers the remote's commit and makes its objects readable without moving a ref", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  const foreign = await foreignCommit(fixture, { branch: "main", ref: MAIN, name: "foreign" })
  const refsBefore = await gitOk(fixture.root, ["for-each-ref"])
  expect(await fetchRemoteCommit(fixture.root, fixture.remote, MAIN)).toBe(foreign)
  expect(await gitOk(fixture.root, ["show", `${foreign}:file.txt`])).toBe("foreign\n")
  expect(await gitOk(fixture.root, ["for-each-ref"])).toBe(refsBefore)
})

test("a fetch reads a forge's request ref", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  const ref = "refs/pull/7/head"
  const head = await foreignCommit(fixture, { branch: "main", ref, name: "request" })
  expect(await fetchRemoteCommit(fixture.root, fixture.remote, ref)).toBe(head)
})

test("a fetch of a ref the remote lacks fails naming the ref", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  await expect(
    fetchRemoteCommit(fixture.root, fixture.remote, "refs/heads/missing"),
  ).rejects.toThrow(
    `fetch of refs/heads/missing from ${fixture.remote} failed: the remote has no ref refs/heads/missing`,
  )
})

test("concurrent fetches in one repository each answer their own ref's commit", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  const first = await foreignCommit(fixture, { branch: "main", ref: MAIN, name: "first" })
  const otherRef = "refs/heads/other"
  const second = await foreignCommit(fixture, { branch: "main", ref: otherRef, name: "second" })
  expect(first).not.toBe(second)
  const fetched = await Promise.all([
    fetchRemoteCommit(fixture.root, fixture.remote, MAIN),
    fetchRemoteCommit(fixture.root, fixture.remote, otherRef),
    fetchRemoteCommit(fixture.root, fixture.remote, MAIN),
    fetchRemoteCommit(fixture.root, fixture.remote, otherRef),
  ])
  expect(fetched).toEqual([first, second, first, second])
})

test("a fetch returns immediately when the advertised commit already exists locally, and falls back to fetching the ref when raw-OID fetch is refused", async () => {
  const fixture = await remoteFixture()
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  expect(await fetchRemoteCommit(fixture.root, fixture.remote, MAIN)).toBe(fixture.base)

  const allowAny = "allowAny"
  const allowTip = "allowTip"
  await gitOk(fixture.remote, ["config", `uploadpack.${allowAny}SHA1InWant`, "false"])
  await gitOk(fixture.remote, ["config", `uploadpack.${allowTip}SHA1InWant`, "false"])
  const foreign = await foreignCommit(fixture, { branch: "main", ref: MAIN, name: "fallback" })
  expect(await fetchRemoteCommit(fixture.root, fixture.remote, MAIN)).toBe(foreign)
})
