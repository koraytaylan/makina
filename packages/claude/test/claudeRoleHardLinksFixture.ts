import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import type { LinkCheck } from "../src/roleHardLinks.ts"

const scratch = scratchDirectories("makina-role-hard-links-")

/**
 * A checkout, a protected state tree with its bridge token, a plugin code tree with one file, a writable cache beside
 * the checkout (a declared toolchain's tree), and a read-only pinned tree inside that cache. All paths are canonical.
 */
export async function layout() {
  const base = await realpath(await scratch())
  const checkout = join(base, "checkout")
  const state = join(base, "state")
  const code = join(base, "code")
  const cache = join(base, "cache")
  const pinned = join(cache, "pinned")
  await mkdir(checkout)
  await mkdir(state)
  await mkdir(code)
  await mkdir(pinned, { recursive: true })
  await writeFile(join(checkout, "README.md"), "readme\n")
  const secret = join(state, "bridge-token")
  await writeFile(secret, "secret\n")
  const tool = join(code, "tool.js")
  await writeFile(tool, "tool\n")
  return { base, checkout, state, code, cache, pinned, secret, tool }
}

/**
 * The check of a role whose checkout is its only writable tree and its Git directory, unless the overrides name
 * others. Protected trees are directory masks unless a path is a file.
 */
export function checkOf(
  checkout: string,
  overrides: Partial<LinkCheck> & Pick<LinkCheck, "protectedPaths">,
): LinkCheck {
  return {
    stateTrees: [],
    roleTrees: [checkout],
    writableTrees: [checkout],
    unwritableTrees: [],
    ...overrides,
  }
}
