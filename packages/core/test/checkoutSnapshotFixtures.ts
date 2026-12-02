import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { commitAll } from "../src/gitTree.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

/** A repository with one committed input file and an ignored `out/` directory. */
async function seedRepository(scratchDirectory: () => Promise<string>): Promise<string> {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, ".gitignore"), "out/\n")
  await writeFile(join(root, "input"), "original\n")
  await commitAll(root, "test: seed the checkout", { withoutHooks: true })
  return root
}

/**
 * Registers the per-file scratch cleanup and returns the seeded repository and scratch
 * factories. Call it at a test file's top level so the cleanup belongs to that file.
 */
export function registerCheckoutFixtures(): {
  repository: () => Promise<string>
  scratchDirectory: () => Promise<string>
} {
  const scratchDirectory = scratchDirectories("makina-checkout-state-")
  return { repository: () => seedRepository(scratchDirectory), scratchDirectory }
}
