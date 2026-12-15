/**
 * Test preload: every test process keeps its host state (attempt records, planning
 * records, locks) in a private scratch state home under the task cache, never in the
 * developer's own state, and can send no request off this machine. Stale homes from
 * earlier processes are pruned at start, since bun test workers do not reliably run exit
 * hooks. A preload hook runs after every test of every file, so it removes the scratch
 * fixtures each test created.
 *
 * The network fence: every HTTP(S) request that is not to loopback goes through a proxy
 * on a loopback port nothing listens on, so it fails at once (Bun's fetch, curl, Git and
 * npm all honor the proxy variables); Git may only use local repositories; provider and
 * forge credentials are removed; and the real host programs (`claude`, `opencode`, `gh`)
 * are shadowed on `PATH` by stubs that refuse to run. The host's own environment accessor
 * refuses a test process this preload did not fence (`TEST_ISOLATION_KEY`).
 */
import { afterEach } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { taskScratchRoot } from "../src/execution.ts"
import { TEST_ISOLATION_KEY, TEST_ISOLATION_VALUE } from "../src/hostEnvironment.ts"
import { hostPlatform } from "../src/hostPlatform.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { LOGIN_PATH_REGISTRY_KEY } from "../src/loginPath.ts"
import { removeScratchDirectories } from "./execution.ts"

const SECONDS_PER_MINUTE = 60
const MILLISECONDS_PER_SECOND = 1000
const MINUTES_PER_HOUR = 60
/** Test homes older than an hour belong to finished processes. */
const STALE_MS = MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
/** The state homes live under the process's task scratch (see taskScratchRoot), else the home cache. */
const cache = join(taskScratchRoot(Bun.env) ?? join(homedir(), ".cache"), "makina-test-state")
mkdirSync(cache, { recursive: true })
for (const name of readdirSync(cache)) {
  const path = join(cache, name)
  // Another worker pruning the same directory may have removed it since the listing.
  const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs
  if (modified !== undefined && Date.now() - modified > STALE_MS) {
    rmSync(path, { recursive: true, force: true })
  }
}
const run = mkdtempSync(join(cache, "run-"))
Bun.env.XDG_STATE_HOME = run
// A role without an explicit execution environment inherits TMPDIR and can write
// its parent. Keep both below a private build directory, apart from the fixtures.
const scratch = join(run, "build", "tmp")
mkdirSync(scratch, { recursive: true })
Bun.env.TMPDIR = scratch
// The developer's own Git hooks and templates are no part of what a fixture proves, and they start
// a process for every commit of the thousands the suite makes.
Bun.env.GIT_CONFIG_GLOBAL = "/dev/null"
Bun.env.GIT_CONFIG_NOSYSTEM = "1"
Bun.env.GIT_CONFIG_COUNT = "5"
Bun.env.GIT_CONFIG_KEY_0 = "maintenance.auto"
Bun.env.GIT_CONFIG_VALUE_0 = "false"
Bun.env.GIT_CONFIG_KEY_1 = "init.templateDir"
Bun.env.GIT_CONFIG_VALUE_1 = ""
Bun.env.GIT_CONFIG_KEY_2 = "core.preloadIndex"
Bun.env.GIT_CONFIG_VALUE_2 = "false"
Bun.env.GIT_CONFIG_KEY_3 = "user.name"
Bun.env.GIT_CONFIG_VALUE_3 = "Makina Test"
Bun.env.GIT_CONFIG_KEY_4 = "user.email"
Bun.env.GIT_CONFIG_VALUE_4 = "test@example.invalid"

/** A loopback address and port nothing listens on (the discard port), so a proxied request fails at once. */
const DEAD_PROXY = "http://127.0.0.1:9"
/** Destinations a test may still reach directly: its own loopback servers. */
const LOOPBACK_HOSTS = "127.0.0.1,localhost,::1,[::1]"
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
  Bun.env[name] = DEAD_PROXY
  Bun.env[name.toLowerCase()] = DEAD_PROXY
}
Bun.env.NO_PROXY = LOOPBACK_HOSTS
Bun.env.no_proxy = LOOPBACK_HOSTS
// Git reaches only repositories on disk: no https, ssh or git protocol remote.
Bun.env.GIT_ALLOW_PROTOCOL = "file"

/** Variables that hold a credential for a model provider, a forge or a cloud. */
const CREDENTIAL_NAME =
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|SESSION_TOKEN|TOKEN|SECRET|SECRET_ACCESS_KEY|PASSWORD)$/u
/** Provider endpoints and settings a real client would read; tests pass their own. */
const PROVIDER_PREFIX = /^(?:ANTHROPIC|OPENAI|OPENROUTER|CEREBRAS|GEMINI|AWS|AZURE)_/u
for (const name of Object.keys(Bun.env)) {
  if (CREDENTIAL_NAME.test(name) || PROVIDER_PREFIX.test(name)) {
    delete Bun.env[name]
  }
}
Bun.env.ANTHROPIC_BASE_URL = DEAD_PROXY
Bun.env.OPENAI_BASE_URL = DEAD_PROXY

// A real host program, should one still start, finds no login or configuration of the developer's.
const hostHome = join(run, "host-home")
for (const [name, tree] of [
  ["CLAUDE_CONFIG_DIR", "claude"],
  ["XDG_CONFIG_HOME", "config"],
  ["XDG_DATA_HOME", "data"],
] as const) {
  const path = join(hostHome, tree)
  mkdirSync(path, { recursive: true })
  Bun.env[name] = path
}

/** Programs that would reach a live host, model or forge; tests use their own stubs instead. */
const REFUSED_PROGRAMS = ["claude", "opencode", "gh", "zenity", "kdialog", "secret-tool"]
/** A stub's mode: executable by everyone, writable by its owner. */
const EXECUTABLE_MODE = 0o755
const refusing = join(run, "refused-bin")
mkdirSync(refusing)
for (const program of REFUSED_PROGRAMS) {
  const stub = join(refusing, program)
  writeFileSync(
    stub,
    `#!/bin/sh\necho "makina tests refuse to run the real ${program}: no test may reach a live host, model or forge" >&2\nexit 127\n`,
  )
  chmodSync(stub, EXECUTABLE_MODE)
}
Bun.env.PATH = [refusing, Bun.env.PATH ?? ""].join(delimiter)

/** The Xcode launcher macOS installs as `git`, which looks up the developer directory on every run. */
const XCRUN_GIT_LAUNCHER = "/usr/bin/git"
/** The program that names the Git the launcher would run. It exists on macOS alone. */
const XCRUN_PROGRAM = "/usr/bin/xcrun"
// The suite starts Git over a hundred thousand times, and the launcher more than doubles each
// start on macOS, so a link to the Git it would run goes first on `PATH`. On Linux `/usr/bin/git`
// is Git itself, and there is no launcher to go around.
if (hostPlatform() === "macos" && Bun.which("git") === XCRUN_GIT_LAUNCHER) {
  const found = Bun.spawnSync([XCRUN_PROGRAM, "--find", "git"], { env: Bun.env, stderr: "ignore" })
  const git = found.stdout.toString().trim()
  if (found.success && git !== "") {
    const direct = join(run, "git-bin")
    mkdirSync(direct)
    symlinkSync(git, join(direct, "git"))
    Bun.env.PATH = [direct, Bun.env.PATH].join(delimiter)
  }
}

Bun.env[TEST_ISOLATION_KEY] = TEST_ISOLATION_VALUE
reloadSafeRegistry<{ path?: Promise<string | undefined> }>(
  LOGIN_PATH_REGISTRY_KEY,
  () => ({}),
).path = Promise.resolve(Bun.env.PATH)

/**
 * `Bun.spawn` and `Bun.spawnSync` without an `env` give the child the environment this
 * process started with, not the live one, so a child would miss every fence above. Each
 * now defaults `env` to the live, fenced environment; node's `spawn` already does.
 */
type SpawnArguments = [unknown, ...unknown[]]
/** The same spawn arguments with a missing `env` set to the live environment. */
function withLiveEnvironment(args: SpawnArguments): SpawnArguments {
  const [first, ...rest] = args
  if (Array.isArray(first)) {
    const options = (rest[0] ?? {}) as { env?: unknown }
    return [first, { ...options, env: options.env ?? Bun.env }, ...rest.slice(1)]
  }
  const options = first as { env?: unknown }
  return [{ ...options, env: options.env ?? Bun.env }, ...rest]
}
const spawn = Bun.spawn as (...args: SpawnArguments) => unknown
const spawnSync = Bun.spawnSync as (...args: SpawnArguments) => unknown
Object.assign(Bun, {
  spawn: (...args: SpawnArguments) => spawn(...withLiveEnvironment(args)),
  spawnSync: (...args: SpawnArguments) => spawnSync(...withLiveEnvironment(args)),
})

afterEach(removeScratchDirectories)
