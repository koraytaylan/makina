import { afterEach, expect, test } from "bun:test"
import { appendFile, chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { gitOk } from "@makina/core/git.ts"
import { checkoutOnlyShellScope, checkoutOnlyVariables } from "@makina/core/roleCheckoutOnly.ts"
import { type Confinement, roleConfinement } from "@makina/core/roleConfinement.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { commandPrograms } from "@makina/core/toolchainCommands.ts"
import {
  parseToolchains,
  ROLE_TOOLCHAINS_VARIABLE,
  roleToolchains,
  TOOLCHAIN_HOMES,
  toolchainIssues,
} from "@makina/core/toolchains.ts"
import type { Plan } from "@makina/core/types.ts"
import { removeRoleHookFixtures } from "./claudeRoleHarness.ts"

const scratch = scratchDirectories("makina-toolchains-")
afterEach(removeRoleHookFixtures)

/** Owner read, write and execute: an installed program. */
const EXECUTABLE_MODE = 0o755

/** A fake home with `programs` installed as executables under the home-relative `dir`. */
async function installed(home: string, dir: string, programs: string[]): Promise<string> {
  const bin = join(home, dir)
  await mkdir(bin, { recursive: true })
  await Promise.all(
    programs.map(async (name) => {
      const path = join(bin, name)
      await writeFile(path, "#!/bin/sh\n")
      await chmod(path, EXECUTABLE_MODE)
    }),
  )
  return bin
}

/** The role variables of a login shell whose home is `home` and whose `PATH` is `path`. */
function homeVariables(home: string, path: string): Record<string, string> {
  return Object.fromEntries([
    ["HOME", home],
    ["PATH", path],
  ])
}

/** The confinement of a checkout that is a real repository, so Git can read the signing settings it names. */
async function repositoryConfinement(): Promise<Confinement> {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  return roleConfinement(root)
}

/** A plan with `toolchains` and one integration check running `command`. */
function planWith(toolchains: string[] | undefined, command: string): Plan {
  return {
    dir: "/repo/docs/plans/0001-x",
    relPath: "docs/plans/0001-x",
    slug: "0001-x",
    dependsOn: [],
    status: "todo",
    scope: "",
    architecture: "",
    tasks: [],
    checks: [{ name: "suite", command }],
    toolchains,
  }
}

test("a command's programs are the first plain word of each simple command", () => {
  expect(commandPrograms("cargo xtask check")).toEqual(["cargo"])
  expect(commandPrograms("cd sub && RUST_LOG=1 cargo test -p a | tee out")).toEqual([
    "cargo",
    "tee",
  ])
  expect(commandPrograms("env -i timeout 60 bun test; ./scripts/x.sh")).toEqual(["bun"])
  expect(commandPrograms("true")).toEqual([])
})

test("a path-form program word is kept as written, so its location is judged, and a relative path is no program", () => {
  expect(commandPrograms("/home/u/.bun/bin/bun test; ~/.cargo/bin/cargo build")).toEqual([
    "/home/u/.bun/bin/bun",
    "~/.cargo/bin/cargo",
  ])
  expect(commandPrograms("$HOME/.bun/bin/bun x && $HOME/.bun/bin/bun y")).toEqual([
    "$HOME/.bun/bin/bun",
    "$HOME/.bun/bin/bun",
  ])
  expect(commandPrograms("/usr/bin/git status ./x")).toEqual(["/usr/bin/git"])
  expect(commandPrograms("/bin/true")).toEqual([])
})

test("toolchains parse as unique program names, and anything else is refused", () => {
  expect(parseToolchains(undefined)).toEqual({ issues: [] })
  expect(parseToolchains(["cargo", "git"])).toEqual({ toolchains: ["cargo", "git"], issues: [] })
  expect(parseToolchains("cargo").issues).toHaveLength(1)
  expect(parseToolchains(["/usr/bin/cargo"]).issues).toHaveLength(1)
  expect(parseToolchains(["cargo", "cargo"]).issues).toEqual([
    "PLAN.md: toolchains contains duplicate names",
  ])
})

test("authoring refuses an unresolvable toolchain and a home-installed check program left undeclared", async () => {
  const home = await realpath(await scratch())
  const bin = await installed(home, ".cargo/bin", ["cargo"])
  const variables = homeVariables(home, `${bin}:/usr/bin:/bin`)
  expect(
    await toolchainIssues(planWith(["cargo"], "cargo test && ls"), undefined, variables),
  ).toEqual([])
  expect(
    await toolchainIssues(planWith(["cargo", "nosuchtool"], "cargo test"), undefined, variables),
  ).toEqual([
    "PLAN.md toolchains names 'nosuchtool', which resolves to no program on the login PATH",
  ])
  expect(await toolchainIssues(planWith([], "cargo test"), { gates: [] }, variables)).toEqual([
    "check 'suite' runs 'cargo', which is installed under the home directory; add it to PLAN.md toolchains so roles' sandboxed shells can run it",
  ])
  // A configured gate's program counts as well; a system program needs no declaration.
  const gates = [{ name: "lint", command: "cargo clippy" }]
  expect(await toolchainIssues(planWith([], "ls"), { gates }, variables)).toHaveLength(1)
  expect(await toolchainIssues(planWith([], "/usr/bin/env ls"), undefined, variables)).toEqual([])
  // A plan approved before toolchains existed is not judged.
  expect(await toolchainIssues(planWith(undefined, "cargo test"), undefined, variables)).toEqual([])
})

test("a path-form invocation of a home-installed program is refused unless the list declares it", async () => {
  const home = await realpath(await scratch())
  const bunBin = await installed(home, ".bun/bin", ["bun"])
  const variables = homeVariables(home, `${bunBin}:/usr/bin:/bin`)
  const bunPath = join(bunBin, "bun")
  const issue = [
    "check 'suite' runs 'bun', which is installed under the home directory; add it to PLAN.md toolchains so roles' sandboxed shells can run it",
  ]
  expect(await toolchainIssues(planWith([], `${bunPath} test`), undefined, variables)).toEqual(
    issue,
  )
  expect(await toolchainIssues(planWith([], "~/.bun/bin/bun test"), undefined, variables)).toEqual(
    issue,
  )
  expect(
    await toolchainIssues(planWith([], "$HOME/.bun/bin/bun test"), undefined, variables),
  ).toEqual(issue)
  expect(await toolchainIssues(planWith(["bun"], `${bunPath} test`), undefined, variables)).toEqual(
    [],
  )
  // A path-form program that is not an executable under the home is not an installed toolchain.
  expect(
    await toolchainIssues(
      planWith([], `${join(home, ".bun/bin/missing")} run`),
      undefined,
      variables,
    ),
  ).toEqual([])
})

test("a declared toolchain keeps only its own trees, its link target's and its data homes", async () => {
  const home = await realpath(await scratch())
  const cargoBin = await installed(home, ".cargo/bin", ["rustup"])
  await symlink(join(cargoBin, "rustup"), join(cargoBin, "cargo"))
  await mkdir(join(home, ".rustup"))
  const bunBin = await installed(home, ".bun/bin", ["bun"])
  const localBin = await installed(home, ".local/bin", ["tool"])
  const base = homeVariables(home, [cargoBin, bunBin, localBin, "/usr/bin"].join(":"))
  const declared: Record<string, string> = {
    ...base,
    ...checkoutOnlyVariables({ toolchains: ["cargo", "tool"] }),
  }
  expect(roleToolchains(declared)).toEqual(["cargo", "tool"])
  const scope = await checkoutOnlyShellScope(await repositoryConfinement(), declared)
  // The rustup proxy keeps RUSTUP_HOME; bun was not declared; ~/.local stays a container.
  expect(scope.writable).toEqual([join(home, ".cargo"), localBin, join(home, ".rustup")])
  // Without a declaration every home toolchain on the PATH is kept.
  const legacy = await checkoutOnlyShellScope(await repositoryConfinement(), base)
  expect(legacy.writable).toContain(join(home, ".bun"))
  expect(declared[ROLE_TOOLCHAINS_VARIABLE]).toBe("cargo:tool")
})

test("a spawn's readable trees are bound read-only, after the hidden roots", async () => {
  const tree = await realpath(await scratch())
  const variables = { ...homeVariables(tree, ""), ...checkoutOnlyVariables({ readable: [tree] }) }
  const scope = await checkoutOnlyShellScope(await repositoryConfinement(), variables)
  expect(scope.readable).toContain(tree)
  expect(scope.writable).not.toContain(tree)
  expect(checkoutOnlyVariables({ readable: [] })).toEqual({})
})

test("a signing checkout keeps exactly what signing needs, and a non-signing one keeps none of it", async () => {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  const confinement = await roleConfinement(root)
  // A scratch directory of its own, outside the checkout and removed with the other fixtures.
  const gnupg = await realpath(await scratch())
  const variables = { ...homeVariables(root, ""), ...Object.fromEntries([["GNUPGHOME", gnupg]]) }
  expect((await checkoutOnlyShellScope(confinement, variables)).writable).not.toContain(gnupg)
  await gitOk(root, ["config", "commit.gpgsign", "true"])
  expect((await checkoutOnlyShellScope(confinement, variables)).writable).toContain(gnupg)
  // SSH signing keeps the agent socket and the key file read-only instead.
  const socket = join(gnupg, "agent.sock")
  await writeFile(socket, "")
  await gitOk(root, ["config", "gpg.format", "ssh"])
  await gitOk(root, ["config", "user.signingkey", socket])
  const ssh = await checkoutOnlyShellScope(confinement, {
    ...variables,
    ...Object.fromEntries([["SSH_AUTH_SOCK", socket]]),
  })
  expect(ssh.readable).toContain(socket)
  expect(ssh.writable).not.toContain(gnupg)
})

test("a signing checkout whose Git configuration cannot be read is refused, not taken as unsigned", async () => {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  const confinement = await roleConfinement(root)
  const variables = homeVariables(root, "")
  await gitOk(root, ["config", "commit.gpgsign", "true"])
  await appendFile(join(root, ".git", "config"), "[broken\n")
  await expect(checkoutOnlyShellScope(confinement, variables)).rejects.toThrow(
    "could not read Git setting",
  )
})

test("the toolchain data homes a checkout-only shell keeps are one table, named by variable and default", () => {
  let goCache = ".cache/go-build"
  let pipCache = ".cache/pip"
  let pnpmHome = ".local/share/pnpm"
  if (process.platform === "darwin") {
    goCache = "Library/Caches/go-build"
    pipCache = "Library/Caches/pip"
    pnpmHome = "Library/pnpm"
  }
  expect(TOOLCHAIN_HOMES).toEqual([
    ["CARGO_HOME", ".cargo"],
    ["RUSTUP_HOME", ".rustup"],
    ["GOPATH", "go"],
    ["GOCACHE", goCache],
    ["BUN_INSTALL", ".bun"],
    ["NVM_DIR", ".nvm"],
    ["NPM_CONFIG_CACHE", ".npm"],
    ["UV_CACHE_DIR", ".cache/uv"],
    ["UV_PYTHON_INSTALL_DIR", ".local/share/uv"],
    ["PIP_CACHE_DIR", pipCache],
    ["PNPM_HOME", pnpmHome],
    ["npm_config_store_dir", join(pnpmHome, "store")],
  ])
})
