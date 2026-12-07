import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { EXECUTABLE_MODE, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-program-stub-")

/**
 * A directory, in a scratch directory a test removes, holding a program called `name` that runs
 * `body`, a POSIX shell script whose arguments are `$1` and on. Put it on a `PATH` a test gives the
 * code under test.
 */
export async function programStub(name: string, body: string): Promise<string> {
  const directory = join(await scratch(), "bin")
  await mkdir(directory)
  const stub = join(directory, name)
  await writeFile(stub, `#!/bin/sh\n${body}\n`)
  await chmod(stub, EXECUTABLE_MODE)
  return directory
}
