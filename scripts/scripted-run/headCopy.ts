/** This checkout's committed HEAD as a plugin folder, so a live proof of a change needs no deploy. */

import { mkdir, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { run } from "./liveSession.ts"

/** The checkout these scripts belong to. */
const CHECKOUT = fileURLToPath(new URL("../..", import.meta.url))

/** Export HEAD to `<root>/tmp/head-plugin`, with the checkout's dependencies linked, and return the folder. */
async function headCopy(root: string): Promise<string> {
  const copy = join(root, "tmp", "head-plugin")
  await rm(copy, { recursive: true, force: true })
  await mkdir(copy, { recursive: true })
  run(["sh", "-c", `git archive HEAD | tar -x -C '${copy}'`], CHECKOUT)
  await symlink(join(CHECKOUT, "node_modules"), join(copy, "node_modules"), "dir")
  return copy
}

export { headCopy }
