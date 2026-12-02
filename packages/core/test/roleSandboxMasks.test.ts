import { describe, expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { BASH_PROGRAM } from "../src/execution.ts"
import { confinedCommand, roleConfinement, sandboxAvailable } from "../src/roleConfinement.ts"
import { NO_WRITABLE_SCOPE } from "../src/roleConfinementScope.ts"
import { runShell } from "../src/runShell.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-role-masks-")

/** The bridge token the main session's credential holds; a role's shell must never print it. */
const CREDENTIAL_TEXT = "bridge-secret-mask-probe\n"

/**
 * A repository standing in for the plugin's own code root, with the bridge credential under it, as the engine
 * places it. Every path is canonical, as the masks the role hook derives are.
 */
async function pluginRootWithCredential(): Promise<{ directory: string; credential: string }> {
  const pluginRoot = await realpath(await scratch())
  await initTestRepository(pluginRoot)
  const directory = join(pluginRoot, "credential")
  await mkdir(directory)
  const credential = join(directory, "bridge-token")
  await writeFile(credential, CREDENTIAL_TEXT)
  return { directory, credential }
}

/** A repository standing in for a role's checkout, whose confinement the shell is built from. */
async function checkoutRepository(): Promise<string> {
  const checkout = await realpath(await scratch())
  await initTestRepository(checkout)
  return checkout
}

describe.skipIf(!(await sandboxAvailable(process.cwd())))(
  "a plain role's shell masks the bridge credential under the plugin root",
  () => {
    test("a masked credential file reads as empty, while an unmasked one prints the token", async () => {
      const { credential } = await pluginRootWithCredential()
      const checkout = await checkoutRepository()
      const confinement = await roleConfinement(checkout)
      const read = `cat ${credential} 2>/dev/null; echo done`
      const unmasked = await runShell(
        checkout,
        confinedCommand(read, BASH_PROGRAM, confinement, NO_WRITABLE_SCOPE),
      )
      expect(unmasked.output).toContain("bridge-secret-mask-probe")
      const masked = await runShell(
        checkout,
        confinedCommand(read, BASH_PROGRAM, confinement, {
          writable: [],
          masks: [{ path: credential, kind: "file" }],
        }),
      )
      expect(masked.output).not.toContain("bridge-secret-mask-probe")
      expect(masked.output).toContain("done")
    })

    test("a directory mask over the credential's directory hides the token from the shell", async () => {
      const { directory, credential } = await pluginRootWithCredential()
      const checkout = await checkoutRepository()
      const confinement = await roleConfinement(checkout)
      const run = await runShell(
        checkout,
        confinedCommand(
          `cat ${credential} 2>/dev/null; ls ${directory}; echo done`,
          BASH_PROGRAM,
          confinement,
          {
            writable: [],
            masks: [{ path: directory, kind: "directory" }],
          },
        ),
      )
      expect(run.output).not.toContain("bridge-secret-mask-probe")
      expect(run.output).not.toContain("bridge-token")
      expect(run.output).toContain("done")
    })
  },
)
