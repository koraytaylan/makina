import { afterEach, describe, expect, test } from "bun:test"
import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import {
  CHECKOUT,
  CONFINEMENT,
  factoryTaskCheckout,
  removeRoleHookFixtures,
} from "@makina/claude/test/claudeRoleHarness.ts"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import { HOST_CONFIGURATION_NAMES } from "@makina/core/hostConfigurationPaths.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { outsideCheckoutRefusal } from "@makina/core/roleCheckoutOnly.ts"
import {
  confinementRefusal,
  ownWritableTrees,
  SANDBOX_REGISTRY_KEY,
  type SandboxProbe,
  sharedGitRefusal,
} from "@makina/core/roleConfinement.ts"
import { bashWritesSharedGit } from "@makina/core/roleConfinementScope.ts"
import {
  BWRAP_PREFIX,
  bubblewrapCheckoutOnlyCommand as checkoutOnlyCommand,
  bubblewrapConfinedCommand as confinedCommand,
  plainSandboxProbeCommand,
  sandboxProbeCommand,
} from "@makina/core/roleSandboxBubblewrap.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pluginSessionsFixture } from "@makina/opencode/test/pluginSessionsFixture.ts"
import { separateGitDirectoryCheckout } from "./roleConfinementCheckout.ts"

const scratch = scratchDirectories("makina-role-elsewhere-")
const cleanups: Array<() => Promise<void>> = []
afterEach(removeRoleHookFixtures)
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

test("the named Bash rule binds a main working tree's shared .git through its writable checkout, held in place with its config read-only and its commondir, worktree configuration and hooks where they exist, and no other", () => {
  const mainTree = {
    checkout: "/repo",
    repository: "/repo",
    gitDirectory: "/repo/.git",
    commonDirectory: "/repo/.git",
  }
  const repositoryConfiguration = HOST_CONFIGURATION_NAMES.map(
    (name) => `'--ro-bind-try' '/repo/${name}' '/repo/${name}'`,
  ).join(" ")
  expect(bashWritesSharedGit(mainTree)).toBe(true)
  expect(confinedCommand(COMMAND, BASH_PROGRAM, mainTree)).toBe(
    `${BWRAP_PREFIX} ${NAMESPACE} '--ro-bind' '/repo' '/repo' '--bind' '/repo' '/repo' '--bind' '/repo/.git' '/repo/.git' '--ro-bind' '/repo/.git/config' '/repo/.git/config' '--ro-bind-try' '/repo/.git/commondir' '/repo/.git/commondir' '--ro-bind-try' '/repo/.git/config.worktree' '/repo/.git/config.worktree' '--ro-bind-try' '/repo/.git/hooks' '/repo/.git/hooks' ${repositoryConfiguration} --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'${EXIT}`,
  )
  expect(bashWritesSharedGit(CONFINEMENT)).toBe(false)
})

test("without a sandbox, a role shell command that changed the main working tree fails", async () => {
  const h = await fixture()
  const checkout = await factoryTaskCheckout(h.root)
  const probe = reloadSafeRegistry<SandboxProbe>(SANDBOX_REGISTRY_KEY, () => ({}))
  const saved = probe.probe
  probe.probe = Promise.resolve(false)
  try {
    const architect = await h.spawn(checkout, [], true)
    await expect(
      h.hooks.shell(architect, `printf stray > ${join(h.root, "stray")}`, checkout),
    ).rejects.toThrow("is outside your checkout")
    await h.hooks.shell(architect, "printf ok > inside", checkout)
  } finally {
    probe.probe = saved
  }
})

test("without a sandbox, a separate-Git-directory role's write to its main working tree is detected after it runs, not prevented", async () => {
  const h = await fixture()
  const { main, checkout } = await separateGitDirectoryCheckout(await realpath(await scratch()))
  const probe = reloadSafeRegistry<SandboxProbe>(SANDBOX_REGISTRY_KEY, () => ({}))
  const saved = probe.probe
  probe.probe = Promise.resolve(false)
  try {
    const architect = await h.spawn(checkout, [], true)
    const stray = join(main, "stray")
    await expect(h.hooks.shell(architect, `printf stray > ${stray}`, checkout)).rejects.toThrow(
      `refused: ${main} is outside your checkout`,
    )
    // The limit, stated in the role's documentation: the write landed before the refusal and nothing undoes it.
    expect(await readFile(stray, "utf8")).toBe("stray")
  } finally {
    probe.probe = saved
  }
})

test("a mask holding the role's checkout is applied before the checkout's binds, so the checkout stays visible", () => {
  const masks = [{ path: "/repo", kind: "directory" as const }]
  expect(confinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, { writable: [], masks })).toBe(
    `${BWRAP_PREFIX} ${NAMESPACE} '--ro-bind' '/repo' '/repo' '--tmpfs' '/repo' ${ROLE_TREES} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'${EXIT}`,
  )
})

const COMMAND = "echo hi"
/** What follows bubblewrap, so the invoking shell stays its parent and passes its status on. */
const EXIT = "; exit $?"
/** The namespace words every plain role sandbox gives its shell: its own process namespace and `/proc`. */
const NAMESPACE = "'--unshare-pid' '--proc' '/proc'"
const ROLE_TREES = `'--bind' '${CHECKOUT}' '${CHECKOUT}' '--ro-bind' '/repo/.git' '/repo/.git' '--bind' '/repo/.git/wt' '/repo/.git/wt' '--bind-try' '/repo/.git/wt/info' '/repo/.git/wt/info'`
/** The words that end a linked role's mounts: the files that decide its checkout's Git configuration, read-only, and its sparse patterns where they exist. */
const GIT_CONFIGURATION = `'--ro-bind' '${CHECKOUT}/.git' '${CHECKOUT}/.git' '--ro-bind' '/repo/.git/wt/commondir' '/repo/.git/wt/commondir' '--ro-bind' '/repo/.git/wt/config.worktree' '/repo/.git/wt/config.worktree' '--ro-bind-try' '/repo/.git/wt/info/sparse-checkout' '/repo/.git/wt/info/sparse-checkout'`
/** The words that end every view: each name of host configuration at the checkout's root, read-only where it exists. */
const HOST_CONFIGURATION = HOST_CONFIGURATION_NAMES.map(
  (name) => `'--ro-bind-try' '${CHECKOUT}/${name}' '${CHECKOUT}/${name}'`,
).join(" ")
const BIND_PREFIX = `${BWRAP_PREFIX} ${NAMESPACE} '--ro-bind' '/repo' '/repo' ${ROLE_TREES}`
const CHECKOUT_ONLY_PREFIX = `${BWRAP_PREFIX} ${NAMESPACE} '--tmpfs' '/home' ${ROLE_TREES}`

test("without masks the confined command keeps the OpenCode form exactly", () => {
  expect(confinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT)).toBe(
    `${BIND_PREFIX} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'${EXIT}`,
  )
})

test("an environment file adds only its words: bubblewrap reads it through --args, from a redirection", () => {
  const environmentFile = "/state/role/shell-environment"
  const scope = { writable: [], environmentFile }
  expect(confinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, scope)).toBe(
    `${BIND_PREFIX} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --args 9 --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi' 9< '${environmentFile}'${EXIT}`,
  )
  expect(
    checkoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, { ...scope, hidden: ["/home"] }),
  ).toBe(
    `${CHECKOUT_ONLY_PREFIX} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --args 9 --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi' 9< '${environmentFile}'${EXIT}`,
  )
})

test("without an environment file the checkout-only command keeps the OpenCode form exactly", () => {
  expect(
    checkoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, { writable: [], hidden: ["/home"] }),
  ).toBe(
    `${CHECKOUT_ONLY_PREFIX} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'${EXIT}`,
  )
})

test("masks hide a directory behind a tmpfs and a file behind /dev/null, after the binds", () => {
  const masks = [
    { path: "/state/role", kind: "directory" as const },
    { path: "/state/role/bridge-token", kind: "file" as const },
  ]
  expect(confinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, { writable: [], masks })).toBe(
    `${BIND_PREFIX} '--tmpfs' '/state/role' '--ro-bind' '/dev/null' '/state/role/bridge-token' ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent -- '${BASH_PROGRAM}' -c 'echo hi'${EXIT}`,
  )
})

test("the plain sandbox probe is the view a role shell runs in, with its process namespace, and /bin/true", () => {
  expect(plainSandboxProbeCommand()).toBe(`${BWRAP_PREFIX} --unshare-pid --proc /proc -- /bin/true`)
  expect(plainSandboxProbeCommand(["--clearenv"])).toBe(
    `${BWRAP_PREFIX} --unshare-pid --proc /proc --clearenv -- /bin/true`,
  )
})

test("the sandbox probes are one builder's commands: the same bubblewrap prefix and /bin/true, with the named view", () => {
  expect(sandboxProbeCommand(["--ro-bind", "/", "/"])).toBe(
    `${BWRAP_PREFIX} --ro-bind / / -- /bin/true`,
  )
  expect(sandboxProbeCommand(["--tmpfs", "/tmp"])).toBe(`${BWRAP_PREFIX} --tmpfs /tmp -- /bin/true`)
})

test("path-led confinement refusals keep a path that itself begins with refused:", () => {
  const path = "refused:notes/a.md"
  expect(confinementRefusal(path, CONFINEMENT)).toStartWith(
    `refused: ${path} is outside your checkout ${CONFINEMENT.checkout};`,
  )
  expect(sharedGitRefusal(path, CONFINEMENT)).toStartWith(
    `refused: ${path} is inside the shared Git directory`,
  )
  expect(outsideCheckoutRefusal(path, CONFINEMENT)).toStartWith(
    `refused: ${path} is outside your checkout ${CONFINEMENT.checkout};`,
  )
})

describe("ownWritableTrees", () => {
  test("a main working tree's role writes its checkout and the shared Git directory, which is its own", () => {
    const repository = "/repo"
    const confinement = {
      checkout: repository,
      repository,
      gitDirectory: join(repository, ".git"),
      commonDirectory: join(repository, ".git"),
    }
    expect(ownWritableTrees(confinement)).toEqual([repository, join(repository, ".git")])
  })

  test("a linked role writes its checkout and its own Git directory, not the shared one", () => {
    const repository = "/repo"
    const confinement = {
      checkout: "/repo-wt",
      repository,
      gitDirectory: join(repository, ".git", "worktrees", "wt"),
      commonDirectory: join(repository, ".git"),
    }
    expect(ownWritableTrees(confinement)).toEqual([
      "/repo-wt",
      join(repository, ".git", "worktrees", "wt"),
    ])
  })
})
