/** The launcher Node runs: it refuses a missing or old Bun, and otherwise passes arguments and the exit status through. */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { constants } from "node:os"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { shellQuote } from "@makina/core/execution.ts"
import { CLAUDE_CONFIG_DIR_KEY } from "@makina/core/externalKeys.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { FAILURE_EXIT_CODE } from "../src/cli.ts"
import { readCliManifest } from "../src/cliManifest.ts"

/** The launcher this package ships. */
const LAUNCHER = join(import.meta.dir, "..", "bin", "makina.mjs")
/** What a shell adds to a signal's number to report a command the signal ended. */
const SIGNALLED_STATUS_BASE = 128
/** A stub program's mode: executable by its owner. */
const EXECUTABLE_MODE = 0o755
/** The Node that runs the launcher; the launcher is untestable without one. */
const NODE = Bun.which("node")
/** The Bun that runs the tests, which the launcher must find on PATH to run the command line. */
const BUN_DIRECTORY = dirname(process.execPath)

const fixture = scratchDirectories("makina-launcher-")

/** Runs the launcher with `words` under the search path `path`, and answers its exit status and output. */
function launch(path: string, words: string): Promise<{ code: number; output: string }> {
  return sh(
    dirname(LAUNCHER),
    `PATH=${shellQuote(path)} ${shellQuote(NODE ?? "node")} ${shellQuote(LAUNCHER)} ${words}`,
  )
}

describe.skipIf(NODE === null)("with Node installed", () => {
  test("no bun on PATH, or a bun older than the manifest names, is refused in one sentence naming bun.sh", async () => {
    const { minimumBun } = await readCliManifest()
    const empty = await fixture()
    expect(await launch(empty, "version")).toEqual({
      code: FAILURE_EXIT_CODE,
      output: `\nmakina runs on Bun ${minimumBun} or later, and no bun program is on PATH; install Bun from https://bun.sh, then run makina again.\n`,
    })
    const old = join(await fixture(), "bin")
    await mkdir(old)
    await writeFile(
      join(old, "bun"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\necho "launched:$*"\n',
    )
    await chmod(join(old, "bun"), EXECUTABLE_MODE)
    expect(await launch(old, "install")).toEqual({
      code: FAILURE_EXIT_CODE,
      output: `\nmakina runs on Bun ${minimumBun} or later, and the bun on PATH is 1.0.0; upgrade it (bun upgrade, or see https://bun.sh), then run makina again.\n`,
    })
    const doc = await launch(old, "doctor")
    expect(doc.code).toBe(0)
    expect(doc.output).toContain("launched:")
    expect(doc.output).toContain("doctor")
    const bare = await launch(old, "")
    expect(bare.code).toBe(0)
    expect(bare.output).toContain("launched:")
  })

  test("a command line a signal ended ends the launcher by the same signal, never with status 0", async () => {
    const { minimumBun } = await readCliManifest()
    // A bun that answers the version check, then ends itself by SIGTERM in place of running the command line.
    const stub = join(await fixture(), "bin")
    await mkdir(stub)
    await writeFile(
      join(stub, "bun"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${minimumBun}; exit 0; fi\nkill -TERM $$\n`,
    )
    await chmod(join(stub, "bun"), EXECUTABLE_MODE)
    // The shell prints the launcher's status itself: 128 and the signal's number, as it reports a signalled command.
    const ended = await launch(`${stub}:/usr/bin:/bin`, 'version; echo "status=$?"')
    expect(ended.output).toContain(`status=${SIGNALLED_STATUS_BASE + constants.signals.SIGTERM}`)
  })

  test("with a recent bun it runs the command line, passing the arguments and the exit status through", async () => {
    const { version } = await readCliManifest()
    expect(await launch(BUN_DIRECTORY, "--version")).toEqual({ code: 0, output: `${version}\n\n` })
    const unknown = await launch(BUN_DIRECTORY, "nonsense")
    expect(unknown.code).toBe(FAILURE_EXIT_CODE)
    expect(unknown.output).toContain("refused: makina has no command nonsense.")
  })
})

describe.skipIf(NODE === null)("with deferred settings resolution", () => {
  test("version and help defer settings resolution so a relative CLAUDE_CONFIG_DIR does not fail startup", async () => {
    const { version } = await readCliManifest()
    const withRelative = await sh(
      dirname(LAUNCHER),
      `PATH=${shellQuote(BUN_DIRECTORY)} ${CLAUDE_CONFIG_DIR_KEY}=relative-claude ${shellQuote(NODE ?? "node")} ${shellQuote(LAUNCHER)} --version`,
    )
    expect(withRelative).toEqual({ code: 0, output: `${version}\n\n` })
  })
})

test("CLI runtime module graph pulls zero external npm dependencies", async () => {
  const mainEntry = resolve(import.meta.dir, "..", "src", "main.ts")
  const built = await Bun.build({ entrypoints: [mainEntry], target: "bun", metafile: true })
  const imported = Object.values(built.metafile?.inputs ?? {}).flatMap((entry) =>
    entry.imports.map((specifier) => specifier.path),
  )
  const external = [...new Set(imported)].filter(
    (spec) =>
      !(
        isBuiltin(spec) ||
        spec.startsWith("bun:") ||
        spec.startsWith("packages/") ||
        spec.startsWith("@makina/") ||
        spec.startsWith("/") ||
        spec.startsWith(".")
      ),
  )
  expect(external).toEqual([])
  expect(readFileSync(mainEntry, "utf8")).toContain("get paths()")
})
