import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM, shellQuote } from "../src/execution.ts"
import { HOME_KEY, PATH_KEY, TMPDIR_KEY } from "../src/externalKeys.ts"
import { checkoutOnlySandboxAvailable, checkoutOnlyShellScope } from "../src/roleCheckoutOnly.ts"
import {
  checkoutOnlyCommand,
  confinedCommand,
  roleConfinement,
  sandboxAvailable,
} from "../src/roleConfinement.ts"
import { runShell } from "../src/runShell.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { bySandbox } from "./sandboxMechanism.ts"
import { pollUntil } from "./timing.ts"

const scratch = scratchDirectories("makina-role-writes-")

/** A shell line that prints `<label>-written` when the write to `path` succeeds and `<label>-refused` when it fails. */
function writeProbe(label: string, path: string): string {
  return `(printf ${label} > ${shellQuote(path)}) 2>/dev/null && echo ${label}-written || echo ${label}-refused`
}

/** Whether a host path exists after the sandboxed shell ran. */
function hostEntries(path: string): Promise<string[]> {
  return readdir(path).catch(() => [])
}

describe.skipIf(!(await checkoutOnlySandboxAvailable(process.cwd())))(
  "a checkout-only role's shell writes only its declared trees, in the real sandbox",
  () => {
    test("the checkout, build directory and process temporary directory are writable, the temporary directory privately, while the Bun install cache is read-only; a system path and the home are not persisted", async () => {
      const home = await realpath(await scratch())
      const repository = await realpath(await scratch())
      await initTestRepository(repository)
      const build = join(home, "build")
      const scratchDirectory = join(build, "scratch-probe")
      const cache = join(home, ".bun", "install", "cache")
      const bunBin = join(home, ".bun", "bin")
      await mkdir(scratchDirectory, { recursive: true })
      await mkdir(cache, { recursive: true })
      await mkdir(bunBin, { recursive: true })
      await writeFile(join(bunBin, "bun"), "#!/bin/sh\necho pinned\n")
      const variables = {
        [HOME_KEY]: home,
        [PATH_KEY]: [bunBin, "/usr/bin", "/bin"].join(":"),
        [TMPDIR_KEY]: scratchDirectory,
      }
      const confinement = await roleConfinement(repository)
      const scope = await checkoutOnlyShellScope(confinement, variables)
      const script = [
        writeProbe("checkout", join(repository, "probe.txt")),
        writeProbe("build", join(build, "probe.txt")),
        writeProbe("cache", join(cache, "probe.txt")),
        writeProbe("temporary", join(scratchDirectory, "probe.txt")),
        writeProbe("system", "/usr/makina-role-write-probe.txt"),
        writeProbe("home", join(home, "private-probe.txt")),
      ].join("; ")
      const run = await runShell(
        repository,
        checkoutOnlyCommand(script, BASH_PROGRAM, confinement, scope),
      )
      for (const label of ["checkout", "build", "temporary"]) {
        expect(run.output).toContain(`${label}-written`)
      }
      // The read-only system root refuses the write; the home is a private tmpfs under bubblewrap, so its write
      // never persists, and Seatbelt refuses the write outright.
      expect(run.output).toContain(bySandbox("home-written", "home-refused"))
      expect(run.output).toContain("system-refused")
      expect(run.output).not.toContain("system-written")
      expect(await hostEntries(repository)).toContain("probe.txt")
      expect(await hostEntries(build)).toContain("probe.txt")
      expect(run.output).toContain("cache-refused")
      expect(run.output).not.toContain("cache-written")
      expect(await hostEntries(cache)).toEqual([])
      // Bubblewrap gives each call an empty tmpfs there; under Seatbelt it is the role's own scratch directory.
      expect(await hostEntries(scratchDirectory)).toEqual(bySandbox([], ["probe.txt"]))
      expect(await hostEntries(home)).not.toContain("private-probe.txt")
    })
  },
)

describe.skipIf(!(await checkoutOnlySandboxAvailable(process.cwd())))(
  "a toolchain's bin directory in the checkout-only sandbox",
  () => {
    test("a toolchain's bin directory stays read-only wherever it lies in a writable tree, and the rest of that tree stays writable", async () => {
      const home = await realpath(await scratch())
      const repository = await realpath(await scratch())
      await initTestRepository(repository)
      const build = join(home, "build")
      const scratchDirectory = join(build, "scratch-probe")
      const bunBin = join(home, ".bun", "bin")
      const buildBin = join(build, "bin")
      await mkdir(scratchDirectory, { recursive: true })
      await mkdir(bunBin, { recursive: true })
      await mkdir(buildBin, { recursive: true })
      await writeFile(join(bunBin, "bun"), "#!/bin/sh\necho pinned\n")
      await writeFile(join(buildBin, "tool"), "#!/bin/sh\necho tool\n")
      const variables = {
        [HOME_KEY]: home,
        [PATH_KEY]: [bunBin, buildBin, "/usr/bin", "/bin"].join(":"),
        [TMPDIR_KEY]: scratchDirectory,
      }
      const confinement = await roleConfinement(repository)
      const scope = await checkoutOnlyShellScope(confinement, variables)
      const script = [
        writeProbe("bin", join(bunBin, "probe.txt")),
        writeProbe("tool", join(buildBin, "probe.txt")),
        writeProbe("toolchain", join(home, ".bun", "probe.txt")),
        writeProbe("build", join(build, "probe.txt")),
      ].join("; ")
      const run = await runShell(
        repository,
        checkoutOnlyCommand(script, BASH_PROGRAM, confinement, scope),
      )
      expect(run.output).toContain("bin-refused")
      expect(run.output).toContain("tool-refused")
      expect(run.output).toContain("toolchain-written")
      expect(run.output).toContain("build-written")
      expect(await hostEntries(bunBin)).toEqual(["bun"])
      expect(await hostEntries(buildBin)).toEqual(["tool"])
      expect(await hostEntries(join(home, ".bun"))).toContain("probe.txt")
      expect(await hostEntries(build)).toContain("probe.txt")
    })
  },
)

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "a plain role's shell writes only its checkout and declared trees, in the real sandbox",
  () => {
    test("the checkout, build directory and temporary directory are writable and a sibling of the repository is refused", async () => {
      const root = await realpath(await scratch())
      const repository = join(root, "repository")
      await mkdir(repository, { recursive: true })
      await initTestRepository(repository)
      const build = join(root, "build")
      const scratchDirectory = join(build, "scratch-plain")
      await mkdir(scratchDirectory, { recursive: true })
      const confinement = await roleConfinement(repository)
      const outside = join(root, "outside")
      await mkdir(outside, { recursive: true })
      const script = [
        writeProbe("checkout", join(repository, "probe.txt")),
        writeProbe("build", join(build, "probe.txt")),
        writeProbe("temporary", join(scratchDirectory, "probe.txt")),
        writeProbe("outside", join(outside, "probe.txt")),
      ].join("; ")
      const run = await runShell(
        repository,
        confinedCommand(script, BASH_PROGRAM, confinement, {
          writable: [build],
          scratch: scratchDirectory,
        }),
      )
      expect(run.output).toContain("checkout-written")
      expect(run.output).toContain("build-written")
      expect(run.output).toContain("temporary-written")
      expect(run.output).toContain("outside-refused")
      expect(run.output).not.toContain("outside-written")
      expect(await hostEntries(outside)).toEqual([])
      expect(await hostEntries(scratchDirectory)).toEqual(bySandbox([], ["probe.txt"]))
    })
  },
)

/** The status a sandboxed command exits with, which its invoking shell must pass on. */
const SANDBOXED_STATUS = 3

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "a plain role's sandbox lives as long as its own shell",
  () => {
    test("a sandboxed command runs to its end after the process that started its shell exits, and keeps its status", async () => {
      const repository = await realpath(await scratch())
      await initTestRepository(repository)
      const confinement = await roleConfinement(repository)
      const marker = join(repository, "finished")
      const command = confinedCommand(
        `sleep 0.3; printf done > ${shellQuote(marker)}`,
        BASH_PROGRAM,
        confinement,
      )
      // The starter exits while the command runs, as a host thread that forked the shell may: the sandbox must not die with it.
      const starter = spawnSync(
        BASH_PROGRAM,
        ["-c", `(${command}) >/dev/null 2>&1 & sleep 0.1; exit 0`],
        {
          cwd: repository,
          stdio: "ignore",
        },
      )
      expect(starter.status).toBe(0)
      expect(await pollUntil(() => existsSync(marker), { attempts: 30, intervalMs: 100 })).toBe(
        true,
      )
      expect(
        (
          await runShell(
            repository,
            confinedCommand(`exit ${SANDBOXED_STATUS}`, BASH_PROGRAM, confinement),
          )
        ).code,
      ).toBe(SANDBOXED_STATUS)
    })
  },
)
