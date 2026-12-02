import { describe, expect, test } from "bun:test"
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM } from "../src/execution.ts"
import { BUN_INSTALL_CACHE_DIR_KEY, HOME_KEY, PATH_KEY, TMPDIR_KEY } from "../src/externalKeys.ts"
import { checkoutOnlySandboxAvailable, checkoutOnlyShellScope } from "../src/roleCheckoutOnly.ts"
import { checkoutOnlyCommand, roleConfinement } from "../src/roleConfinement.ts"
import { runShell } from "../src/runShell.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-toolchain-")

describe.skipIf(!(await checkoutOnlySandboxAvailable(process.cwd())))(
  "a pinned interpreter inside a writable toolchain tree, in the checkout-only sandbox",
  () => {
    test("Bun's install cache is read-only while the pinned interpreter and its directory are read-only", async () => {
      const home = await realpath(await scratch())
      const bunBin = join(home, ".bun", "bin")
      const cache = join(home, ".bun", "install", "cache")
      await mkdir(bunBin, { recursive: true })
      await mkdir(cache, { recursive: true })
      await mkdir(join(home, "build", "scratch"), { recursive: true })
      const interpreter = join(bunBin, "bun")
      await writeFile(interpreter, "#!/bin/sh\necho pinned\n")
      const variables = Object.fromEntries([
        ["HOME", home],
        ["PATH", [bunBin, "/usr/bin"].join(":")],
        ["TMPDIR", join(home, "build", "scratch")],
      ])
      const repository = await realpath(await scratch())
      await initTestRepository(repository)
      const confinement = await roleConfinement(repository)
      const scope = await checkoutOnlyShellScope(confinement, variables, interpreter)
      const script = [
        `printf cached > ${join(cache, "probe")} && echo cache-written || echo cache-refused`,
        `(printf replaced > ${interpreter}) 2>/dev/null && echo interpreter-replaced || echo interpreter-held`,
        `(rm ${interpreter}) 2>/dev/null && echo interpreter-removed || echo interpreter-kept`,
        "true",
      ].join("; ")
      const run = await runShell(
        repository,
        checkoutOnlyCommand(script, BASH_PROGRAM, confinement, scope),
      )
      expect(run.output).toContain("cache-refused")
      expect(run.output).not.toContain("cache-written")
      expect(await readdir(cache)).toEqual([])
      expect(run.output).toContain("interpreter-held")
      expect(run.output).toContain("interpreter-kept")
      expect(run.output).not.toContain("interpreter-replaced")
      expect(await readFile(interpreter, "utf8")).toBe("#!/bin/sh\necho pinned\n")
    })
  },
)

describe.skipIf(!(await checkoutOnlySandboxAvailable(process.cwd())))(
  "a relocated Bun install cache in the checkout-only sandbox",
  () => {
    test("the cache BUN_INSTALL_CACHE_DIR names stays read-only inside Bun's writable tree", async () => {
      const home = await realpath(await scratch())
      const bunBin = join(home, ".bun", "bin")
      const relocated = join(home, ".bun", "relocated-cache")
      await mkdir(bunBin, { recursive: true })
      await mkdir(relocated, { recursive: true })
      await mkdir(join(home, "build", "scratch"), { recursive: true })
      await writeFile(join(bunBin, "bun"), "#!/bin/sh\necho pinned\n")
      const variables = {
        [HOME_KEY]: home,
        [PATH_KEY]: [bunBin, "/usr/bin"].join(":"),
        [TMPDIR_KEY]: join(home, "build", "scratch"),
        [BUN_INSTALL_CACHE_DIR_KEY]: relocated,
      }
      const repository = await realpath(await scratch())
      await initTestRepository(repository)
      const confinement = await roleConfinement(repository)
      const scope = await checkoutOnlyShellScope(confinement, variables)
      const script = `printf cached > ${join(relocated, "probe")} && echo cache-written || echo cache-refused`
      const run = await runShell(
        repository,
        checkoutOnlyCommand(script, BASH_PROGRAM, confinement, scope),
      )
      expect(run.output).toContain("cache-refused")
      expect(run.output).not.toContain("cache-written")
      expect(await readdir(relocated)).toEqual([])
    })
  },
)
