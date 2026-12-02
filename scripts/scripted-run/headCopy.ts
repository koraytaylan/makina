/** This checkout's committed HEAD as a plugin folder, so a live proof of a change needs no deploy. */

import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { linkSnapshotDependencies } from "@makina/cli/snapshotDependencies.ts"
import { run } from "./liveSession.ts"

/** The checkout these scripts belong to. */
const CHECKOUT = fileURLToPath(new URL("../..", import.meta.url))

/**
 * Export HEAD to `<root>/tmp/head-plugin`, with a `node_modules` of its own whose workspace packages are the copy's and
 * whose other dependencies are the checkout's, linked, and return the folder.
 */
async function headCopy(root: string): Promise<string> {
  const copy = join(root, "tmp", "head-plugin")
  await rm(copy, { recursive: true, force: true })
  await mkdir(copy, { recursive: true })
  run(["sh", "-c", `git archive HEAD | tar -x -C '${copy}'`], CHECKOUT)
  await linkSnapshotDependencies(CHECKOUT, copy)
  return copy
}

export { headCopy }
