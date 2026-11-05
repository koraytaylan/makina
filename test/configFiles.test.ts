import { expect, test } from "bun:test"
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  factoryConfigPath,
  loadFactoryConfig,
  parseFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "../src/config.ts"
import { PERMISSION_MODULUS } from "../src/fsPath.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-config-")

/** A private permission mode distinct from any default creation mode. */
const PRIVATE_CONFIG_MODE = 0o600

/** Run `body` in a fresh directory that is removed afterwards. */
async function inTemporaryRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await scratch()
  await body(root)
}

test("writing factory settings creates the directory and ends the text with one newline", async () => {
  await inTemporaryRoot(async (root) => {
    await writeFactoryConfigText(root, 'base_branch = "main"')
    expect(await readFactoryConfigText(root)).toBe('base_branch = "main"\n')
    await writeFactoryConfigText(root, "concurrency = 2\n")
    expect(await readFile(factoryConfigPath(root), "utf8")).toBe("concurrency = 2\n")
    expect(await readdir(join(root, ".makina"))).toEqual(["factory.toml"])
  })
})

test("replacing factory settings keeps the existing permission mode", async () => {
  await inTemporaryRoot(async (root) => {
    await writeFactoryConfigText(root, "concurrency = 1\n")
    await chmod(factoryConfigPath(root), PRIVATE_CONFIG_MODE)
    await writeFactoryConfigText(root, "concurrency = 3\n")
    const info = await stat(factoryConfigPath(root))
    expect(info.mode % PERMISSION_MODULUS).toBe(PRIVATE_CONFIG_MODE)
    expect(await readFactoryConfigText(root)).toBe("concurrency = 3\n")
  })
})

test("a symlinked settings file is replaced at its real target, keeping the link", async () => {
  await inTemporaryRoot(async (root) => {
    const target = join(root, "shared.toml")
    await writeFile(target, "concurrency = 1\n")
    await writeFactoryConfigText(root, "concurrency = 1\n")
    await rm(factoryConfigPath(root))
    await symlink(target, factoryConfigPath(root))
    await writeFactoryConfigText(root, "concurrency = 4")
    expect(await readFile(target, "utf8")).toBe("concurrency = 4\n")
    expect(await readFactoryConfigText(root)).toBe("concurrency = 4\n")
    expect((await readdir(root)).sort()).toEqual([".makina", "shared.toml"])
  })
})

/** A non-default concurrency that proves the file, not the defaults, was parsed. */
const CUSTOM_CONCURRENCY = 3

test("loading factory settings defaults only a missing file and fails closed otherwise", async () => {
  await inTemporaryRoot(async (root) => {
    expect(await loadFactoryConfig(root)).toEqual(parseFactoryConfig(""))
    await writeFactoryConfigText(root, `concurrency = ${CUSTOM_CONCURRENCY}`)
    expect((await loadFactoryConfig(root)).concurrency).toBe(CUSTOM_CONCURRENCY)
    await writeFactoryConfigText(root, "concurrency = 0")
    await expect(loadFactoryConfig(root)).rejects.toThrow("concurrency")
    // An unreadable settings path is never treated as an empty file.
    await rm(factoryConfigPath(root))
    await mkdir(factoryConfigPath(root))
    await expect(loadFactoryConfig(root)).rejects.toThrow("EISDIR")
  })
})
