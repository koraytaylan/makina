/**
 * The placeholders that hold host configuration where bubblewrap cannot: empty directories for a linked checkout's
 * life, and the two settings files for the time of one role shell command. The platform is a parameter, so every
 * rule runs here; the real sandbox proof is roleSandboxHostConfigurationRoot.test.ts.
 */
import { describe, expect, test } from "bun:test"
import { chmod, lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PATH_KEY } from "../src/externalKeys.ts"
import { PERMISSION_MODULUS, pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { withExcludesEnvironment } from "../src/gitConfiguredHooks.ts"
import { statusClean } from "../src/gitStatus.ts"
import {
  HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES,
  HOST_CONFIGURATION_PLACEHOLDER_FILES,
  makeHostConfigurationDirectories,
  prepareHostConfiguration,
  sweepHostConfigurationFiles,
  withHostConfigurationFiles,
} from "../src/hostConfigurationHold.ts"
import { HOST_CONFIGURATION_NAMES } from "../src/hostConfigurationPaths.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { roleConfinement } from "../src/roleConfinement.ts"
import { runProgramSync } from "../src/runProgramSync.ts"
import { READ_WRITE_MODE } from "./execution.ts"
import { linkedCheckout } from "./hostConfigurationFixture.ts"
import { within } from "./timing.ts"

/** The mode of a placeholder file: no one may write it. */
const READ_ONLY = 0o444
/** A mode of no one's write but with the execute bits, which no placeholder has. */
const READ_EXECUTE = 0o555

/** A command that reports when it has started and ends only when it is released. */
function gate() {
  let release: () => void = () => undefined
  let begin: () => void = () => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    begin = resolve
  })
  return {
    started,
    release: () => release(),
    hold: async () => {
      begin()
      await released
    },
  }
}

/** The permission bits of the file `name` at `checkout`'s root, read without following a link. */
async function permissionsOf(checkout: string, name: string): Promise<number> {
  return (await lstat(join(checkout, name))).mode % PERMISSION_MODULUS
}

/** What the placeholder files at `checkout`'s root look like right now: their size and permission bits. */
function placeholderFiles(checkout: string) {
  return Promise.all(
    HOST_CONFIGURATION_PLACEHOLDER_FILES.map(async (name) => ({
      name,
      size: (await lstat(join(checkout, name))).size,
      mode: await permissionsOf(checkout, name),
    })),
  )
}

/** The names of `checkout`'s root. */
function rootOf(checkout: string): Promise<string[]> {
  return readdir(checkout)
}

test("the placeholders are names the host configuration list declares", () => {
  for (const name of [
    ...HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES,
    ...HOST_CONFIGURATION_PLACEHOLDER_FILES,
  ]) {
    expect(HOST_CONFIGURATION_NAMES).toContain(name)
  }
  expect(HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES).toEqual([".opencode", ".claude", ".agents"])
  expect(HOST_CONFIGURATION_PLACEHOLDER_FILES).toEqual(["opencode.json", "opencode.jsonc"])
})

describe("the empty directories of a linked checkout", () => {
  test("are made where nothing has the name, leave what is there as it is, and are made again without change", async () => {
    const { checkout } = await linkedCheckout()
    await writeFile(join(checkout, ".claude"), "a person's file\n")
    await symlink("nowhere", join(checkout, ".agents"))
    await makeHostConfigurationDirectories(checkout)
    await makeHostConfigurationDirectories(checkout)
    expect((await lstat(join(checkout, ".opencode"))).isDirectory()).toBe(true)
    expect(await readdir(join(checkout, ".opencode"))).toEqual([])
    expect(await readFile(join(checkout, ".claude"), "utf8")).toBe("a person's file\n")
    expect((await lstat(join(checkout, ".agents"))).isSymbolicLink()).toBe(true)
  })

  test("are never in the way of Git: the status is empty and a clean checkout is removed without force", async () => {
    const { root, checkout } = await linkedCheckout()
    await makeHostConfigurationDirectories(checkout)
    const names = await rootOf(checkout)
    for (const name of HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES) {
      expect(names).toContain(name)
    }
    expect(await gitOk(checkout, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
    expect(await statusClean(checkout)).toBe(true)
    await gitOk(root, ["worktree", "remove", checkout])
    expect(await pathPresent(checkout)).toBe(false)
  })
})

describe("the settings files of one role shell command", () => {
  test("exist, empty and read-only, while the command runs, and are gone when it settles", async () => {
    const { checkout } = await linkedCheckout()
    const confinement = await roleConfinement(checkout)
    const during = await withHostConfigurationFiles(
      confinement,
      () => placeholderFiles(checkout),
      "linux",
    )
    expect(during).toEqual([
      { name: "opencode.json", size: 0, mode: READ_ONLY },
      { name: "opencode.jsonc", size: 0, mode: READ_ONLY },
    ])
    expect(await rootOf(checkout)).not.toContain("opencode.json")
    expect(await rootOf(checkout)).not.toContain("opencode.jsonc")
    expect(await gitOk(checkout, ["status", "--porcelain"])).toBe("")
  })

  test("are removed when the command fails too, and the failure is the command's own", async () => {
    const { checkout } = await linkedCheckout()
    const confinement = await roleConfinement(checkout)
    await expect(
      withHostConfigurationFiles(
        confinement,
        () => Promise.reject(new Error("the command failed")),
        "linux",
      ),
    ).rejects.toThrow("the command failed")
    expect(await rootOf(checkout)).not.toContain("opencode.json")
  })

  test("are never made under Seatbelt, which names a path and needs none", async () => {
    const { checkout } = await linkedCheckout()
    const confinement = await roleConfinement(checkout)
    const seen = await withHostConfigurationFiles(confinement, () => rootOf(checkout), "macos")
    expect(seen).not.toContain("opencode.json")
    expect(seen).not.toContain("opencode.jsonc")
  })

  test("are never made in a main working tree, which is the person's own", async () => {
    const { root } = await linkedCheckout()
    const confinement = await roleConfinement(root)
    const seen = await withHostConfigurationFiles(confinement, () => rootOf(root), "linux")
    expect(seen).not.toContain("opencode.json")
  })
})

describe("the settings files of commands that run together", () => {
  test("stay until the last command in one checkout settles, and a name a person has is never touched", async () => {
    const { checkout } = await linkedCheckout()
    await writeFile(join(checkout, "opencode.jsonc"), "{}\n")
    const confinement = await roleConfinement(checkout)
    const first = gate()
    const second = gate()
    const firstRun = withHostConfigurationFiles(confinement, first.hold, "linux")
    await within(first.started, "the first command to start")
    const secondRun = withHostConfigurationFiles(confinement, second.hold, "linux")
    await within(second.started, "the second command to start")
    first.release()
    await firstRun
    expect(await pathPresent(join(checkout, "opencode.json"))).toBe(true)
    second.release()
    await secondRun
    expect(await pathPresent(join(checkout, "opencode.json"))).toBe(false)
    expect(await readFile(join(checkout, "opencode.jsonc"), "utf8")).toBe("{}\n")
  })

  test("are left as they are when what stands there is no longer an empty file", async () => {
    const { checkout } = await linkedCheckout()
    const confinement = await roleConfinement(checkout)
    await withHostConfigurationFiles(
      confinement,
      async () => {
        await chmod(join(checkout, "opencode.json"), READ_WRITE_MODE)
        await writeFile(join(checkout, "opencode.json"), "{}\n")
      },
      "linux",
    )
    expect(await readFile(join(checkout, "opencode.json"), "utf8")).toBe("{}\n")
    expect(await pathPresent(join(checkout, "opencode.jsonc"))).toBe(false)
  })
})

describe("what a killed host left behind", () => {
  test("a settings file that is empty and read-only is swept, and nothing else is", async () => {
    const { checkout } = await linkedCheckout()
    // Git checks a tracked file out as 0644 or 0755, so an empty read-only one is a placeholder.
    await writeFile(join(checkout, "opencode.json"), "", { mode: READ_ONLY })
    await writeFile(join(checkout, "opencode.jsonc"), "", { mode: READ_WRITE_MODE })
    await writeFile(join(checkout, ".mcp.json"), "", { mode: READ_ONLY })
    await sweepHostConfigurationFiles(checkout)
    expect(await pathPresent(join(checkout, "opencode.json"))).toBe(false)
    expect(await pathPresent(join(checkout, "opencode.jsonc"))).toBe(true)
    expect(await pathPresent(join(checkout, ".mcp.json"))).toBe(true)
  })

  test.each([
    ["with something in it", "{}\n", READ_ONLY],
    ["writable by its owner", "", READ_WRITE_MODE],
    ["executable", "", READ_EXECUTE],
  ])("a settings file %s is left", async (_label, content, mode) => {
    const { checkout } = await linkedCheckout()
    await writeFile(join(checkout, "opencode.json"), content)
    await chmod(join(checkout, "opencode.json"), mode)
    await sweepHostConfigurationFiles(checkout)
    expect(await readFile(join(checkout, "opencode.json"), "utf8")).toBe(content)
  })

  test("a directory or a link of that name is left", async () => {
    const { checkout } = await linkedCheckout()
    await mkdir(join(checkout, "opencode.json"))
    await symlink("elsewhere", join(checkout, "opencode.jsonc"))
    await sweepHostConfigurationFiles(checkout)
    expect((await lstat(join(checkout, "opencode.json"))).isDirectory()).toBe(true)
    expect((await lstat(join(checkout, "opencode.jsonc"))).isSymbolicLink()).toBe(true)
  })
})

describe("preparing a role's checkout before its session exists", () => {
  test("makes the directories and sweeps the files of a linked checkout under bubblewrap", async () => {
    const { checkout } = await linkedCheckout()
    await writeFile(join(checkout, "opencode.json"), "")
    await chmod(join(checkout, "opencode.json"), READ_ONLY)
    await prepareHostConfiguration(checkout, "linux")
    const names = await rootOf(checkout)
    for (const name of HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES) {
      expect(names).toContain(name)
    }
    expect(names).not.toContain("opencode.json")
  })

  test("sweeps nothing while a command of this process runs in the checkout", async () => {
    const { checkout } = await linkedCheckout()
    const confinement = await roleConfinement(checkout)
    const seen = await withHostConfigurationFiles(
      confinement,
      async () => {
        await prepareHostConfiguration(checkout, "linux")
        return pathPresent(join(checkout, "opencode.json"))
      },
      "linux",
    )
    expect(seen).toBe(true)
  })

  test("changes nothing on macOS, in a main working tree or in a directory that is no checkout", async () => {
    const { root, checkout } = await linkedCheckout()
    await prepareHostConfiguration(checkout, "macos")
    await prepareHostConfiguration(join(checkout, "missing"), "macos")
    await prepareHostConfiguration(root, "linux")
    expect(await rootOf(checkout)).not.toContain(".opencode")
    expect(await rootOf(root)).not.toContain(".opencode")
  })
})

function runGitStatus(checkout: string, excludesFile: string): Promise<string> {
  const path = hostEnvironment()[PATH_KEY] ?? ""
  const entries = Object.entries(withExcludesEnvironment({ [PATH_KEY]: path }, excludesFile))
  const variables = Object.fromEntries(
    entries.filter((p): p is [string, string] => p[1] !== undefined),
  )
  const result = runProgramSync("git", ["-C", checkout, "status", "--porcelain"], {
    variables,
    timeoutMs: 5000,
    maxBytes: 65_536,
  })
  if (result.ended === "exited" && result.code === 0) {
    return Promise.resolve(result.stdout)
  }
  return Promise.resolve("")
}
test("excludes host-planted settings files from Git via excludesFile and cleans up the exclude file", async () => {
  const { checkout } = await linkedCheckout()
  await writeFile(join(checkout, "work.txt"), "change\n")
  let seenExclude: string | undefined
  const status = await withHostConfigurationFiles(
    await roleConfinement(checkout),
    (excludesFile) => {
      seenExclude = excludesFile
      expect(excludesFile).toBeDefined()
      if (excludesFile === undefined) {
        return Promise.resolve("")
      }
      return runGitStatus(checkout, excludesFile)
    },
    "linux",
  )
  expect(status).toBe("?? work.txt\n")
  expect(seenExclude && (await pathPresent(seenExclude))).toBe(false)
})
