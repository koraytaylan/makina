import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { shellQuote } from "../src/execution.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { fetchRemoteCommit, pushCommit, remoteFetchUrl } from "../src/gitRemote.ts"
import { sharedGitState } from "../src/sharedGitState.ts"
import { withEnv } from "./env.ts"
import { EXECUTABLE_MODE, sh } from "./execution.ts"
import { MISSING_OBJECT } from "./gitFixtures.ts"
import { remoteFixture, remoteRef, URL_CREDENTIALS } from "./gitRemoteFixtures.ts"
import { within } from "./timing.ts"

const MAIN = "refs/heads/main"
/** Git's allow-list of transports, which the test fence narrows to `file`. */
const GIT_ALLOW_PROTOCOL_KEY = "GIT_ALLOW_PROTOCOL"
/** Variables that would take precedence over the configuration the remote calls pass. */
const PROMPT_OVERRIDES = Object.fromEntries(
  ["GIT_ASKPASS", "SSH_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND"].map((name) => [name, undefined]),
)
/** Any trace of the credentials a test URL embeds. */
const CREDENTIAL_TRACE = /secret|hidden|user:/u
/** The requests Git makes of a remote that wants credentials before it gives up: one, or two before Git 2.46. */
const MAX_UNAUTHORIZED_REQUESTS = 2
/** An HTTP status that asks the client for credentials. */
const UNAUTHORIZED = 401
/**
 * Git's own words for a remote that wants credentials it may not ask for, which differ by version:
 * "unable to get password from user" or "Authentication failed for '<url>'".
 */
const NO_CREDENTIAL = /unable to get password from user|Authentication failed for/u
/** How long a remote call refused for want of credentials may take; a prompt would never end. */
const CREDENTIAL_FAILURE_BOUND_MS = 10_000

test("a push and a fetch by URL leave shared Git state unchanged and write no remote-tracking ref", async () => {
  const fixture = await remoteFixture()
  await gitOk(fixture.root, ["remote", "add", "origin", fixture.remote])
  const url = await remoteFetchUrl(fixture.root, "origin")
  const before = await sharedGitState(fixture.root)
  await pushCommit(fixture.root, { url, commit: fixture.base, branch: "main" })
  await fetchRemoteCommit(fixture.root, url, MAIN)
  const after = await sharedGitState(fixture.root)
  expect(after.control).toBe(before.control)
  expect([...after.refs]).toEqual([...before.refs])
  expect([...after.worktrees]).toEqual([...before.worktrees])
  expect(await gitOk(fixture.root, ["for-each-ref", "refs/remotes"])).toBe("")
})

test("a push is refused while a remote's name holds =, and the remote is never contacted", async () => {
  const fixture = await remoteFixture()
  await gitOk(fixture.root, ["remote", "add", "a=b", fixture.remote])
  const push = pushCommit(fixture.root, {
    url: fixture.remote,
    commit: fixture.base,
    branch: "main",
  })
  await expect(push).rejects.toThrow('refused: the remote named a=b has "=" in its name')
  expect(await remoteRef(fixture, MAIN)).toBe("")
})

test("a push never runs the repository's pre-push hook", async () => {
  const fixture = await remoteFixture()
  const marker = join(fixture.parent, "pre-push-ran")
  const hooks = join(fixture.root, ".git", "hooks")
  await mkdir(hooks, { recursive: true })
  const hook = join(hooks, "pre-push")
  await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: EXECUTABLE_MODE })
  await pushCommit(fixture.root, { url: fixture.remote, commit: fixture.base, branch: "main" })
  expect(await remoteRef(fixture, MAIN)).toBe(fixture.base)
  expect(await Bun.file(marker).exists()).toBe(false)
  // A person's own push, outside the host's Git runner, still runs it.
  const direct = await sh(
    fixture.root,
    `git push ${shellQuote(fixture.remote)} ${fixture.base}:refs/heads/direct`,
  )
  expect(direct.code).not.toBe(0)
  expect(await Bun.file(marker).exists()).toBe(true)
})

test.each([
  ["", "main", 'refused: "" is not a valid branch name'],
  ["--force", "main", 'refused: "--force" is not a valid branch name'],
  ["a..b", "main", 'refused: "a..b" is not a valid branch name'],
  ["@{-1}", "main", 'refused: "@{-1}" is not a valid branch name'],
  ["main", "HEAD", "refused: HEAD is not the full id of a commit"],
  ["main", MISSING_OBJECT, `refused: ${MISSING_OBJECT} is not the full id of a commit`],
])(
  "a push to branch %p of commit %p is refused before the remote is contacted",
  async (branch, commit, message) => {
    const fixture = await remoteFixture()
    await expect(pushCommit(fixture.root, { url: fixture.remote, commit, branch })).rejects.toThrow(
      message,
    )
    expect(await gitOk(fixture.remote, ["for-each-ref"])).toBe("")
  },
)

test("an abbreviated commit id is refused before the remote is contacted", async () => {
  const fixture = await remoteFixture()
  const commit = shortOid(fixture.base)
  await expect(
    pushCommit(fixture.root, { url: fixture.remote, commit, branch: "main" }),
  ).rejects.toThrow(`refused: ${commit} is not the full id of a commit`)
  expect(await gitOk(fixture.remote, ["for-each-ref"])).toBe("")
})

test("a remote name, an empty URL and an option in place of a URL are refused", async () => {
  const fixture = await remoteFixture()
  await gitOk(fixture.root, ["remote", "add", "origin", fixture.remote])
  const push = (url: string) =>
    pushCommit(fixture.root, { url, commit: fixture.base, branch: "main" })
  await expect(push("origin")).rejects.toThrow(
    "refused: origin names a configured remote, not a URL",
  )
  await expect(push("")).rejects.toThrow('refused: the remote URL is empty or starts with "-"')
  await expect(fetchRemoteCommit(fixture.root, "--upload-pack=x", MAIN)).rejects.toThrow(
    'refused: the remote URL is empty or starts with "-"',
  )
  expect(await gitOk(fixture.remote, ["for-each-ref"])).toBe("")
  expect(await gitOk(fixture.root, ["for-each-ref", "refs/remotes"])).toBe("")
})

test("a fetch of a ref that is not a full ref name is refused", async () => {
  const fixture = await remoteFixture()
  await expect(fetchRemoteCommit(fixture.root, fixture.remote, "main")).rejects.toThrow(
    "refused: main is not a full ref name",
  )
  await expect(fetchRemoteCommit(fixture.root, fixture.remote, "refs/heads/a..b")).rejects.toThrow(
    "refused: refs/heads/a..b is not a full ref name",
  )
})

test("an aborted signal stops a push and a fetch before the remote is contacted", async () => {
  const fixture = await remoteFixture()
  const controller = new AbortController()
  controller.abort()
  const target = { url: fixture.remote, commit: fixture.base, branch: "main" }
  await expect(pushCommit(fixture.root, target, controller.signal)).rejects.toThrow()
  await expect(
    fetchRemoteCommit(fixture.root, fixture.remote, MAIN, controller.signal),
  ).rejects.toThrow()
  expect(controller.signal.aborted).toBe(true)
  expect(await gitOk(fixture.remote, ["for-each-ref"])).toBe("")
})

test("a URL's embedded credentials never reach a failure message", async () => {
  const fixture = await remoteFixture()
  const url = `https://${URL_CREDENTIALS}@127.0.0.1:9/owner/name.git?token=hidden`
  const redacted = "https://***@127.0.0.1:9/owner/name.git"
  const push = pushCommit(fixture.root, { url, commit: fixture.base, branch: "main" })
  await expect(push).rejects.toThrow(
    `push of ${shortOid(fixture.base)} to branch main on ${redacted} failed: `,
  )
  const pushMessage = String(await push.catch((error: unknown) => error))
  const fetchMessage = String(
    await fetchRemoteCommit(fixture.root, url, MAIN).catch((error: unknown) => error),
  )
  expect(fetchMessage).toContain(`fetch of ${MAIN} from ${redacted} failed: `)
  expect(`${pushMessage}\n${fetchMessage}`).not.toMatch(CREDENTIAL_TRACE)
})

test("an ssh remote runs the repository's ssh command in batch mode", async () => {
  const fixture = await remoteFixture()
  const recorded = join(fixture.parent, "ssh-arguments")
  const ssh = join(fixture.parent, "fake-ssh")
  await writeFile(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${recorded}'\nexit 1\n`, {
    mode: EXECUTABLE_MODE,
  })
  await gitOk(fixture.root, ["config", "core.sshCommand", ssh])
  const fetch = withEnv({ ...PROMPT_OVERRIDES, [GIT_ALLOW_PROTOCOL_KEY]: "file:ssh" }, () =>
    fetchRemoteCommit(fixture.root, "ssh://git@example.invalid/owner/name.git", MAIN),
  )
  await expect(fetch).rejects.toThrow(
    `fetch of ${MAIN} from ssh://***@example.invalid/owner/name.git failed: `,
  )
  const argumentsSeen = (await readFile(recorded, "utf8")).split("\n")
  expect(argumentsSeen.slice(0, 2)).toEqual(["-o", "BatchMode=yes"])
  expect(argumentsSeen).toContain("git@example.invalid")
})

test("an http remote that asks for credentials fails at once instead of prompting", async () => {
  const fixture = await remoteFixture()
  const authorizations: (string | null)[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      authorizations.push(request.headers.get("authorization"))
      return new Response("", {
        status: UNAUTHORIZED,
        headers: { "www-authenticate": 'Basic realm="test"' },
      })
    },
  })
  const url = `http://127.0.0.1:${server.port}/owner/name.git`
  const fetch = withEnv({ ...PROMPT_OVERRIDES, [GIT_ALLOW_PROTOCOL_KEY]: "file:http" }, () =>
    fetchRemoteCommit(fixture.root, url, MAIN),
  )
  const failure = String(
    await within(
      fetch.catch((error: unknown) => error),
      "credential failure",
      CREDENTIAL_FAILURE_BOUND_MS,
    ),
  )
  expect(failure).toContain(`fetch of ${MAIN} from ${url} failed: `)
  expect(failure).toMatch(NO_CREDENTIAL)
  // No request carried a credential, and Git gave up: a Git older than 2.46 has no
  // `credential.interactive`, so it asks `core.askPass`, is given nothing and asks the remote once more.
  expect(authorizations.length).toBeLessThanOrEqual(MAX_UNAUTHORIZED_REQUESTS)
  expect([...new Set(authorizations)]).toEqual([null])
})
