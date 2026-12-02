import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { git, shortOid, WITHOUT_HOOKS } from "./git.ts"
import { exitFailure, type RunResult } from "./gitProcess.ts"
import { resolveRevision } from "./gitRepository.ts"
import { PushRejectedError } from "./pushRejectedError.ts"
import { redactUrlCredentials } from "./remoteRepository.ts"

/** Deadline of one `git ls-remote` against a remote. */
const LS_REMOTE_TIMEOUT_MS = 60_000
/** Deadline of one `git fetch` from a remote. */
const FETCH_TIMEOUT_MS = 300_000
/** Deadline of one `git push` to a remote. */
const PUSH_TIMEOUT_MS = 300_000
/** Deadline of one local Git read made before a remote is contacted. */
const LOCAL_CHECK_TIMEOUT_MS = 10_000
/** Bound on Git's own message quoted in a remote failure. */
const MAX_REMOTE_FAILURE_CHARACTERS = 2000
/** `git remote get-url` exits with this status when no remote has the name. */
const NO_SUCH_REMOTE_EXIT_CODE = 2
/** `git config --get` exits with this status when the key is not set. */
const CONFIG_KEY_UNSET_EXIT_CODE = 1
/** The prefix of every full ref name. */
const REF_PREFIX = "refs/"
/** The namespace a branch name lives under. */
const BRANCH_REF_PREFIX = "refs/heads/"
/** The ssh client a repository without `core.sshCommand` uses. */
const DEFAULT_SSH_COMMAND = "ssh"
/**
 * Porcelain push summaries (`git push --porcelain`: flag, `from:to`, summary) of a ref the remote
 * refused because its branch holds commits the pushed one lacks: `fetch first` when this repository
 * lacks those commits, `non-fast-forward` when it has them.
 */
const NON_FAST_FORWARD_SUMMARIES = new Set([
  "[rejected] (non-fast-forward)",
  "[rejected] (fetch first)",
])
/** The porcelain push flag of a ref that was rejected or failed. */
const REJECTED_FLAG = "!"
/** Fields of one porcelain push status line. */
const PUSH_STATUS_FIELDS = 3
/** Fetch options that keep every ref and `FETCH_HEAD` still and start no background work. */
const FETCH_OPTIONS = [
  "--no-write-fetch-head",
  "--no-tags",
  "--no-recurse-submodules",
  "--no-auto-maintenance",
]

/** Push options: a status line per ref, and no tag, submodule or signed push. */
const PUSH_OPTIONS = ["--porcelain", "--no-follow-tags", "--no-recurse-submodules", "--no-signed"]

/** The URL `remote` pushes to in the repository at `root`. */
function remotePushUrl(root: string, remote: string): Promise<string> {
  return remoteUrl(root, remote, ["--push"])
}

/** The URL `remote` fetches from. */
function remoteFetchUrl(root: string, remote: string): Promise<string> {
  return remoteUrl(root, remote, [])
}

async function remoteUrl(root: string, remote: string, direction: string[]): Promise<string> {
  if (remote === "" || remote.startsWith("-")) {
    throw new Error(`refused: "${remote}" is not a remote name`)
  }
  const args = ["remote", "get-url", ...direction, remote]
  const result = await git(root, args, { timeoutMs: LOCAL_CHECK_TIMEOUT_MS })
  if (result.code === NO_SUCH_REMOTE_EXIT_CODE) {
    throw new Error(`refused: the repository at ${root} has no remote named ${remote}`)
  }
  if (result.code !== 0) {
    throw exitFailure(args, root, result)
  }
  return result.stdout.trim()
}

/**
 * Configuration that keeps a remote command unattended: no hook runs, no credential is asked for
 * (`credential.interactive`, Git 2.46), an asked password is the empty answer of `true`
 * (`core.askPass`), and ssh never prompts (`BatchMode` on the repository's own `core.sshCommand`).
 * `GIT_ASKPASS`, `GIT_SSH_COMMAND` and `GIT_SSH` in the host environment still take precedence.
 */
async function unattendedConfig(root: string): Promise<string[]> {
  const args = ["config", "--get", "core.sshCommand"]
  const configured = await git(root, args, { timeoutMs: LOCAL_CHECK_TIMEOUT_MS })
  if (configured.code !== 0 && configured.code !== CONFIG_KEY_UNSET_EXIT_CODE) {
    throw exitFailure(args, root, configured)
  }
  let ssh = configured.stdout.trim()
  if (configured.code !== 0 || ssh === "") {
    ssh = DEFAULT_SSH_COMMAND
  }
  return [
    ...WITHOUT_HOOKS,
    "-c",
    "credential.interactive=false",
    "-c",
    "core.askPass=true",
    "-c",
    `core.sshCommand=${ssh} -o BatchMode=yes`,
  ]
}

/** One remote invocation, named for its failure messages. */
interface RemoteCall {
  root: string
  /** What the call does, with the URL already redacted. */
  operation: string
  args: string[]
  timeoutMs: number
  signal?: AbortSignal
}

/** A remote failure in plain words, Git's own bounded message included and every URL redacted. */
function remoteFailure(operation: string, reason: string): Error {
  const quoted = excerpt(redactUrlCredentials(reason.trim()), MAX_REMOTE_FAILURE_CHARACTERS)
  return new Error(`${operation} failed: ${quoted}`)
}

/** Git's reason for a failing exit: its stderr, else its stdout, else the exit status. */
function exitReason(result: RunResult): string {
  return result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
}

/**
 * Run one remote invocation with standard input closed. `git()` cannot be killed by a signal, so
 * `signal` is honored before the invocation starts and the deadline bounds it once it runs.
 */
async function runRemote(call: RemoteCall): Promise<RunResult> {
  call.signal?.throwIfAborted()
  try {
    return await git(call.root, call.args, { input: "", timeoutMs: call.timeoutMs })
  } catch (error) {
    throw remoteFailure(call.operation, errorMessage(error))
  }
}

/** Run one remote invocation that must succeed. */
async function runRemoteOk(call: RemoteCall): Promise<string> {
  const result = await runRemote(call)
  if (result.code !== 0) {
    throw remoteFailure(call.operation, exitReason(result))
  }
  return result.stdout
}

/**
 * Refuse a URL that is empty, could be read as an option, or names a configured remote: Git would
 * then use that remote and move its remote-tracking refs, which every running gate and read-only
 * reviewer reads as a change of shared Git state.
 */
async function refuseUnusableUrl(root: string, url: string): Promise<void> {
  if (url === "" || url.startsWith("-")) {
    throw new Error('refused: the remote URL is empty or starts with "-"')
  }
  const remotes = await git(root, ["remote"], { timeoutMs: LOCAL_CHECK_TIMEOUT_MS })
  if (remotes.code !== 0) {
    throw exitFailure(["remote"], root, remotes)
  }
  if (remotes.stdout.split("\n").includes(url)) {
    throw new Error(`refused: ${url} names a configured remote, not a URL`)
  }
}

/** The object the exact ref `ref` names in `git ls-remote` output (`ls-remote` also matches ref-name tails). */
function advertisedObject(listing: string, ref: string): string | undefined {
  for (const line of listing.split("\n")) {
    const [object, name] = line.split("\t")
    if (name === ref && object !== undefined && object !== "") {
      return object
    }
  }
  return undefined
}

/**
 * Fetch `ref` (a full ref name such as refs/heads/main, or refs/pull/7/head) from `url` into the
 * repository's object store and answer the commit it names there. No ref of the repository moves.
 * The commit is the one the remote advertised for `ref`, fetched by its object id with no
 * `FETCH_HEAD` written, so concurrent fetches in one repository never read each other's result.
 */
async function fetchRemoteCommit(
  root: string,
  url: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string> {
  await refuseUnusableUrl(root, url)
  await refuseInvalidRef(root, ref)
  const config = await unattendedConfig(root)
  const call = { root, operation: `fetch of ${ref} from ${redactUrlCredentials(url)}`, signal }
  const listing = await runRemoteOk({
    ...call,
    args: [...config, "ls-remote", "--end-of-options", url, ref],
    timeoutMs: LS_REMOTE_TIMEOUT_MS,
  })
  const advertised = advertisedObject(listing, ref)
  if (advertised === undefined) {
    throw new Error(`${call.operation} failed: the remote has no ref ${ref}`)
  }
  await runRemoteOk({
    ...call,
    args: [...config, "fetch", ...FETCH_OPTIONS, "--end-of-options", url, advertised],
    timeoutMs: FETCH_TIMEOUT_MS,
  })
  const commit = await resolveRevision(root, `${advertised}^{commit}`)
  if (commit === undefined) {
    throw new Error(`${call.operation} failed: ${ref} on the remote names no commit`)
  }
  return commit
}

async function refuseInvalidRef(root: string, ref: string): Promise<void> {
  const valid =
    ref.startsWith(REF_PREFIX) &&
    (await git(root, ["check-ref-format", ref], { timeoutMs: LOCAL_CHECK_TIMEOUT_MS })).code === 0
  if (!valid) {
    throw new Error(`refused: ${ref} is not a full ref name`)
  }
}

/** Refuse a branch name Git would not create, or would expand (`@{-1}`) into another one. */
async function refuseInvalidBranch(root: string, branch: string): Promise<void> {
  if (branch === "" || branch.startsWith("-")) {
    throw new Error(`refused: "${branch}" is not a valid branch name`)
  }
  const args = ["check-ref-format", "--branch", branch]
  const result = await git(root, args, { timeoutMs: LOCAL_CHECK_TIMEOUT_MS })
  if (result.code !== 0 || result.stdout.trim() !== branch) {
    throw new Error(`refused: "${branch}" is not a valid branch name`)
  }
}

/** Refuse anything but the full object id of a commit present in the repository. */
async function refuseUnknownCommit(root: string, commit: string): Promise<void> {
  if ((await resolveRevision(root, `${commit}^{commit}`)) !== commit) {
    throw new Error(
      `refused: ${commit} is not the full id of a commit in the repository at ${root}`,
    )
  }
}

/** Whether porcelain push output says the remote refused `ref` as not a fast-forward. */
function rejectedAsNonFastForward(output: string, ref: string): boolean {
  return output.split("\n").some((line) => {
    const fields = line.split("\t")
    return (
      fields.length === PUSH_STATUS_FIELDS &&
      fields[0] === REJECTED_FLAG &&
      fields[1]?.endsWith(`:${ref}`) === true &&
      NON_FAST_FORWARD_SUMMARIES.has(fields[2] ?? "")
    )
  })
}

/**
 * Make `branch` on the repository at `url` point at `commit`, as a fast-forward only: never forced,
 * by URL so no remote-tracking ref moves, with no hook, prompt or signing.
 * @throws {PushRejectedError} when the remote refuses it because its branch holds commits `commit` lacks.
 */
async function pushCommit(
  root: string,
  target: { url: string; commit: string; branch: string },
  signal?: AbortSignal,
): Promise<void> {
  const { url, commit, branch } = target
  await refuseUnusableUrl(root, url)
  await refuseInvalidBranch(root, branch)
  await refuseUnknownCommit(root, commit)
  const config = await unattendedConfig(root)
  const ref = `${BRANCH_REF_PREFIX}${branch}`
  const remote = redactUrlCredentials(url)
  const operation = `push of ${shortOid(commit)} to branch ${branch} on ${remote}`
  const result = await runRemote({
    root,
    operation,
    args: [...config, "push", ...PUSH_OPTIONS, "--end-of-options", url, `${commit}:${ref}`],
    timeoutMs: PUSH_TIMEOUT_MS,
    signal,
  })
  if (rejectedAsNonFastForward(result.stdout, ref)) {
    throw new PushRejectedError(
      `the branch ${branch} on ${remote} holds commits makina did not make, so ${shortOid(commit)} is not a fast-forward of it; the remote branch was left unchanged`,
    )
  }
  if (result.code !== 0) {
    throw remoteFailure(operation, exitReason(result))
  }
}

export { BRANCH_REF_PREFIX, fetchRemoteCommit, pushCommit, remoteFetchUrl, remotePushUrl }
