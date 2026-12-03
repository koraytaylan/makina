import { describe, expect, test } from "bun:test"
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM, shellQuote } from "../src/execution.ts"
import { pathPresent } from "../src/fsPath.ts"
import { confinedCommand, roleConfinement, sandboxAvailable } from "../src/roleConfinement.ts"
import { runShell } from "../src/runShell.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-pins-")

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "a protected path inside a writable tree, in the real sandbox",
  () => {
    test("a directory above a mask or a read-only program is neither moved nor replaced, so neither is reached at another path", async () => {
      const repository = await realpath(await scratch())
      await initTestRepository(repository)
      const confinement = await roleConfinement(repository)
      const build = await realpath(await scratch())
      await mkdir(join(build, "state", "inner"), { recursive: true })
      await mkdir(join(build, "tool", "bin"), { recursive: true })
      await writeFile(join(build, "state", "inner", "token"), "a protected value\n")
      await writeFile(join(build, "tool", "bin", "program"), "original\n")
      const taken = join(repository, "taken")
      const run = await runShell(
        repository,
        confinedCommand(
          [
            `cd ${shellQuote(build)}`,
            "mv state moved 2>/dev/null && cat moved/inner/token",
            "mv tool away 2>/dev/null && { echo replaced > away/bin/program; mkdir -p tool/bin; echo replaced > tool/bin/program; }",
            `mv ${shellQuote(build)} ${shellQuote(taken)} 2>/dev/null && echo root-moved`,
            `cat ${shellQuote(join(taken, "state", "inner", "token"))} 2>/dev/null`,
            "ln tool/bin/program linked 2>/dev/null && echo replaced > linked",
            "touch state/beside && mv state/beside state/renamed && rm state/renamed && echo siblings-work",
          ].join("; "),
          BASH_PROGRAM,
          confinement,
          {
            writable: [build],
            held: [join(build, "tool", "bin")],
            masks: [{ path: join(build, "state", "inner"), kind: "directory" }],
          },
        ),
      )
      expect(run.output).not.toContain("a protected value")
      expect(run.output).not.toContain("root-moved")
      // What lies beside a protected path is still created, renamed and removed.
      expect(run.output).toContain("siblings-work")
      expect(await readFile(join(build, "tool", "bin", "program"), "utf8")).toBe("original\n")
      expect(await readFile(join(build, "state", "inner", "token"), "utf8")).toBe(
        "a protected value\n",
      )
      expect(new Set(await readdir(build))).toEqual(new Set(["state", "tool"]))
      // Under bubblewrap a writable tree is a mount of its own, so `mv` answers the refused rename by copying what
      // the shell can read: the masked directory is copied empty, and its content is at no other path.
      expect(await pathPresent(join(taken, "state", "inner", "token"))).toBe(false)
    })
  },
)
