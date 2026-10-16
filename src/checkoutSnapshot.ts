import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "./git.ts"

/** Include untracked bytes and index changes; ignored dependency/build output is intentionally excluded. */
export async function checkoutSnapshot(directory: string): Promise<string> {
  const hash = createHash("sha256")
  await [
    ["rev-parse", "HEAD"],
    ["branch", "--show-current"],
    ["diff", "--binary", "HEAD"],
    ["diff", "--cached", "--binary"],
    ["status", "--porcelain", "-z"],
  ].reduce(async (previous, args) => {
    await previous
    hash.update(await gitOk(directory, args))
  }, Promise.resolve())
  const paths = (await gitOk(directory, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
  await paths.sort().reduce(async (previous, path) => {
    await previous
    const file = join(directory, path)
    const info = await lstat(file)
    hash.update(JSON.stringify([path, info.mode]))
    hash.update(info.isSymbolicLink() ? await readlink(file) : await readFile(file))
  }, Promise.resolve())
  return hash.digest("hex")
}
