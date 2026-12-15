/** No Git process the host starts runs a hook that Git configuration defines, whatever the command. */
import { describe, expect, test } from "bun:test"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { GIT_CONFIG_COUNT_KEY } from "../src/externalKeys.ts"
import { pathPresent, unlessMissing } from "../src/fsPath.ts"
import { git, gitOk } from "../src/git.ts"
import { HOOK_LISTINGS } from "../src/gitConfiguredHooks.ts"
import { commitAll } from "../src/gitTree.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories, sh } from "./execution.ts"
import { programStub } from "./programStub.ts"
import { pollUntil } from "./timing.ts"

const scratch = scratchDirectories("makina-git-configured-hooks-")

/** The variable that names the global configuration file Git reads. */
const GIT_CONFIG_GLOBAL_KEY = "GIT_CONFIG_GLOBAL"

/** The variable that holds the programs' search path. */
const PATH_KEY = "PATH"

/** The Git calls the stub of one test records: two reads of a revision, a status and the one listing. */
const CALLS_WITH_ONE_LISTING = 4

/** The start of the listing's own words, which no other host call has. */
const LISTING_WORDS = "--get-regexp ^hook"

/** What a call whose hooks could not be listed says: its own arguments, then why it was not run, with the listing's stderr. */
const LISTING_FAILURE =
  /^git rev-parse HEAD failed in .*: its configured hooks could not be listed, so it was not run: .*bad config/u

/** The text a call's result holds when its hooks could not be listed, up to the listing's own stderr. */
const NOT_RUN = "its configured hooks could not be listed, so it was not run: "

/**
 * Whether the Git a test runs knows the hooks that configuration defines (`hook.<name>.event`, Git 2.54 and
 * newer), which an older Git ignores.
 */
const CONFIGURED_HOOKS_KNOWN =
  (
    await sh(
      await scratch(),
      "git init -q && git -c hook.known.event=pre-commit -c hook.known.command=true hook list pre-commit",
    )
  ).code === 0

/** Hooks are listed afresh by the next host call, so one configured after an earlier call is seen. */
function forgetHookListings(): void {
  reloadSafeRegistry(HOOK_LISTINGS, () => new Map()).clear()
}

async function read(path: string): Promise<string> {
  return await unlessMissing(readFile(path, "utf8"), "")
}

/** A repository on `main` with one commit, and the path of a file in its Git directory that configured hooks append to. */
async function repository(): Promise<{ root: string; marker: string }> {
  const root = join(await scratch(), "repository")
  await mkdir(root)
  await initTestRepository(root)
  await writeFile(join(root, "tracked.txt"), "base\n")
  await commitAll(root, "test: base")
  return { root, marker: join(root, ".git", "configured-hooks-ran") }
}

/** The command of a configured hook that appends `line` to `marker`. */
function recording(marker: string, line: string): string {
  // Git adds the hook's own arguments to this command, which the colon takes.
  return `echo '${line}' >> '${marker}' && :`
}

/** The configuration text that defines a hook for each of `names` on `event`, each recording its own name in `marker`. */
function hooksConfiguration(marker: string, names: readonly string[], event: string): string {
  return names
    .map((name) => `[hook "${name}"]\n\tevent = ${event}\n\tcommand = ${recording(marker, name)}\n`)
    .join("")
}

/**
 * Make one plain `git commit` in `root`, through a shell and so outside the host's runner, and answer the
 * names the hooks it ran recorded in `marker`, once each and in order, emptying `marker` again. A test
 * proves with it that the Git it runs would run the hooks, so none passes because Git ignores them.
 */
async function plainRuns(root: string, marker: string): Promise<string[]> {
  const commit = await sh(root, "git commit -q --allow-empty -m 'test: plain'")
  if (commit.code !== 0) {
    throw new Error(`the plain commit failed: ${commit.output}`)
  }
  const names = [...new Set((await read(marker)).split("\n"))].filter(Boolean)
  await writeFile(marker, "")
  return names.sort(compareCodeUnits)
}

describe.skipIf(!CONFIGURED_HOOKS_KNOWN)("a hook a configuration file defines", () => {
  test("a host commit runs no pre-commit hook the repository's own configuration defines", async () => {
    const { root, marker } = await repository()
    await appendFile(
      join(root, ".git", "config"),
      hooksConfiguration(marker, ["probe"], "pre-commit"),
    )
    forgetHookListings()
    expect(await plainRuns(root, marker)).toEqual(["probe"])
    await writeFile(join(root, "tracked.txt"), "changed\n")
    const head = await commitAll(root, "test: host commit")
    expect(await gitOk(root, ["show", `${head}:tracked.txt`])).toBe("changed\n")
    expect(await read(marker)).toBe("")
  })

  test("a host commit, a branch update and a checkout run no hook the global configuration defines", async () => {
    const { root, marker } = await repository()
    const globalConfiguration = join(await scratch(), "global.gitconfig")
    const events = ["pre-commit", "reference-transaction", "post-checkout"]
    await writeFile(
      globalConfiguration,
      events.map((event) => hooksConfiguration(marker, [`on-${event}`], event)).join(""),
    )
    await withEnv({ [GIT_CONFIG_GLOBAL_KEY]: globalConfiguration }, async () => {
      forgetHookListings()
      expect(await plainRuns(root, marker)).toEqual(["on-pre-commit", "on-reference-transaction"])
      await writeFile(join(root, "tracked.txt"), "changed\n")
      await commitAll(root, "test: host commit")
      await gitOk(root, ["branch", "side"])
      await gitOk(root, ["update-ref", "refs/heads/other", "HEAD"])
      const checkout = join(await scratch(), "linked")
      await gitOk(root, ["worktree", "add", "-q", "-b", "task", checkout])
      await gitOk(checkout, ["checkout", "-q", "side"])
      expect(await read(marker)).toBe("")
    })
  })
})

describe.skipIf(!CONFIGURED_HOOKS_KNOWN)("a hook named as the event it runs on", () => {
  test("is refused by a Git that refuses the name, for the host's calls too, and runs on a Git that accepts it only switched off", async () => {
    const { root, marker } = await repository()
    await appendFile(
      join(root, ".git", "config"),
      hooksConfiguration(marker, ["pre-commit"], "pre-commit"),
    )
    forgetHookListings()
    const plain = await sh(root, "git commit -q --allow-empty -m 'test: plain'")
    const plainMarker = await read(marker)
    await writeFile(marker, "")
    await writeFile(join(root, "tracked.txt"), "changed\n")
    const failure = await commitAll(root, "test: host commit").then(
      () => "",
      (error: unknown) => errorMessage(error),
    )
    const outcome = {
      plainMarker,
      hostFailedWithGitsWords: failure.includes(plain.output.trim()) && failure !== "",
      hostMarker: await read(marker),
    }
    let expectedPlainMarker = ""
    if (plain.code === 0) {
      expectedPlainMarker = "pre-commit\n"
    }
    // A Git that accepts the name ran the hook plainly and the host's call ran it switched off; one that
    // refuses it refuses the host's call with its own words, and the hook runs for neither.
    expect(outcome).toEqual({
      plainMarker: expectedPlainMarker,
      hostFailedWithGitsWords: plain.code !== 0,
      hostMarker: "",
    })
  })
})

describe.skipIf(!CONFIGURED_HOOKS_KNOWN)("a hook a configuration defines under any name", () => {
  test("a hook whose name holds a dot, a space, an equals sign or a non-ASCII letter is switched off whole", async () => {
    const { root, marker } = await repository()
    const names = ["a.b", "a b", "a=b", "Ünï"]
    await appendFile(join(root, ".git", "config"), hooksConfiguration(marker, names, "pre-commit"))
    forgetHookListings()
    expect(await plainRuns(root, marker)).toEqual(names.sort(compareCodeUnits))
    await writeFile(join(root, "tracked.txt"), "changed\n")
    await commitAll(root, "test: host commit")
    expect(await read(marker)).toBe("")
  })

  test("the numbered settings a process already holds keep working beside the ones that switch a hook off", async () => {
    const { root, marker } = await repository()
    await appendFile(
      join(root, ".git", "config"),
      hooksConfiguration(marker, ["probe"], "pre-commit"),
    )
    forgetHookListings()
    expect(hostEnvironment()[GIT_CONFIG_COUNT_KEY]).toBeDefined()
    expect(await plainRuns(root, marker)).toEqual(["probe"])
    await writeFile(join(root, "tracked.txt"), "changed\n")
    await commitAll(root, "test: host commit")
    expect(await read(marker)).toBe("")
    expect((await gitOk(root, ["config", "--get", "user.name"])).trim()).toBe("Makina Test")
  })
})

test("a host call in a directory that is no repository still runs", async () => {
  const outside = await scratch()
  const answer = await git(outside, ["rev-parse", "--git-dir"])
  expect(answer.code).not.toBe(0)
  expect(answer.stderr).toContain("not a git repository")
  await gitOk(outside, ["init", "-q", "-b", "main"])
  expect((await gitOk(outside, ["rev-parse", "--git-dir"])).trim()).toBe(".git")
})

test("the hooks a directory configures are listed once for the host calls made in it within the bound", async () => {
  const { root } = await repository()
  const log = join(await scratch(), "git-calls")
  const real = (await sh(root, "command -v git")).output.trim()
  const stub = await programStub("git", `echo "$*" >> '${log}'\nexec '${real}' "$@"`)
  forgetHookListings()
  await withEnv(
    { [PATH_KEY]: `${stub}${delimiter}${hostEnvironment()[PATH_KEY] ?? ""}` },
    async () => {
      await gitOk(root, ["rev-parse", "HEAD"])
      await gitOk(root, ["rev-parse", "HEAD"])
      await gitOk(root, ["status", "--porcelain"])
    },
  )
  const calls = (await read(log)).split("\n").filter(Boolean)
  expect(calls).toHaveLength(CALLS_WITH_ONE_LISTING)
  expect(calls.filter((call) => call.includes(LISTING_WORDS))).toHaveLength(1)
})

test("a listing that fails fails the call as its own command, saying why it was not run", async () => {
  const { root } = await repository()
  await writeFile(join(root, ".git", "config"), "[hook\n")
  forgetHookListings()
  await expect(gitOk(root, ["rev-parse", "HEAD"])).rejects.toThrow(LISTING_FAILURE)
})

const SHORT_CALLER_TIMEOUT_MS = 25
const LONG_CALLER_TIMEOUT_MS = 5000

test("a call whose hooks could not be listed answers the listing's exit status and the reason, and ran nothing", async () => {
  const { root } = await repository()
  await writeFile(join(root, ".git", "config"), "[hook\n")
  forgetHookListings()
  const answer = await git(root, ["branch", "never-made"])
  expect(answer.code).not.toBe(0)
  expect(answer.stdout).toBe("")
  expect(answer.stderr.startsWith(NOT_RUN)).toBe(true)
  expect(answer.stderr).toContain("bad config")
  expect((await sh(root, "test ! -e .git/refs/heads/never-made")).code).toBe(0)
})

test("a short caller timeout on configured-hook discovery does not kill a concurrent caller's shared probe", async () => {
  const { root } = await repository()
  const real = (await sh(root, "command -v git")).output.trim()
  const stub = await programStub(
    "git",
    `for arg in "$@"; do
  if [ "$arg" = "--get-regexp" ]; then
    sleep 0.1
    break
  fi
done
exec '${real}' "$@"`,
  )
  forgetHookListings()
  const head = (await sh(root, "git rev-parse HEAD")).output.trim()
  await withEnv(
    { [PATH_KEY]: `${stub}${delimiter}${hostEnvironment()[PATH_KEY] ?? ""}` },
    async () => {
      const settle = (call: Promise<string>) =>
        call.then(
          (value) => ({ ok: true as const, value: value.trim() }),
          (error: unknown) => ({ ok: false as const, error: errorMessage(error) }),
        )
      const [shortCall, longCall] = await Promise.all([
        settle(gitOk(root, ["rev-parse", "HEAD"], { timeoutMs: SHORT_CALLER_TIMEOUT_MS })),
        settle(gitOk(root, ["rev-parse", "HEAD"], { timeoutMs: LONG_CALLER_TIMEOUT_MS })),
      ])
      expect(shortCall.ok).toBe(false)
      expect(String((shortCall as { error?: string }).error)).toContain(
        `timed out after ${SHORT_CALLER_TIMEOUT_MS}ms`,
      )
      expect(longCall).toEqual({ ok: true, value: head })
    },
  )
})

const PROBE_START_POLL = { attempts: 500, intervalMs: 5 }

test("an aborted sole hook probe kills the probe and does not poison the next call", async () => {
  const { root } = await repository()
  const real = (await sh(root, "command -v git")).output.trim()
  const startedFile = join(await scratch(), "probe-started")
  const stub = await programStub(
    "git",
    `for arg in "$@"; do
  if [ "$arg" = "--get-regexp" ] && [ ! -e '${startedFile}' ]; then
    : > '${startedFile}'
    exec sleep 5
  fi
done
exec '${real}' "$@"`,
  )
  forgetHookListings()
  const head = (await sh(root, "git rev-parse HEAD")).output.trim()
  await withEnv(
    { [PATH_KEY]: `${stub}${delimiter}${hostEnvironment()[PATH_KEY] ?? ""}` },
    async () => {
      const controller = new AbortController()
      const first = gitOk(root, ["rev-parse", "HEAD"], { signal: controller.signal })
      expect(await pollUntil(() => pathPresent(startedFile), PROBE_START_POLL)).toBe(true)
      controller.abort(new Error("caller aborted"))
      await expect(first).rejects.toThrow("caller aborted")
      const answer = await gitOk(root, ["rev-parse", "HEAD"], {
        timeoutMs: LONG_CALLER_TIMEOUT_MS,
      })
      expect(answer.trim()).toBe(head)
    },
  )
})
