import { expect, test } from "bun:test"
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  factoryConfigPath,
  loadFactoryConfig,
  MAX_FACTORY_SETTINGS_BYTES,
  parseFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "../src/config.ts"
import { NOT_REGULAR_FILE_CODE, OVER_BOUND_CODE } from "../src/fsBoundedRead.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { registeredServiceSecrets } from "../src/serviceSecrets.ts"
import { scratchDirectories, sh } from "./execution.ts"
import { within } from "./timing.ts"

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

test("a rejected settings file stays intact and registers no token environment variable", async () => {
  await inTemporaryRoot(async (root) => {
    const text = [
      "[github]",
      'token_env = "TEST_CONFIG_TOKEN"',
      "[watch]",
      "poll_secnds = 60",
      "",
    ].join("\n")
    const secrets = registeredServiceSecrets()
    await writeFactoryConfigText(root, text)
    await expect(loadFactoryConfig(root)).rejects.toThrow(
      "factory.toml: watch.poll_secnds is not a setting; [watch] takes poll_seconds. Did you mean 'poll_seconds'?",
    )
    expect(await readFactoryConfigText(root)).toBe(text)
    expect(registeredServiceSecrets()).toEqual(secrets)
  })
})

test("a new settings file and a new .makina directory are private to their owner", async () => {
  await inTemporaryRoot(async (root) => {
    await writeFactoryConfigText(root, "concurrency = 2")
    expect((await stat(factoryConfigPath(root))).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
    expect((await stat(join(root, ".makina"))).mode % PERMISSION_MODULUS).toBe(
      PRIVATE_DIRECTORY_MODE,
    )
  })
})

test("settings that are a FIFO are refused by name, and the read never waits for a writer", async () => {
  await inTemporaryRoot(async (root) => {
    await mkdir(join(root, ".makina"))
    expect((await sh(join(root, ".makina"), "mkfifo factory.toml")).code).toBe(0)
    await expect(within(readFactoryConfigText(root), "the settings read")).rejects.toThrow(
      `${factoryConfigPath(root)} is unreadable (${NOT_REGULAR_FILE_CODE})`,
    )
  })
})

test("settings longer than the bound are refused by name, never read whole", async () => {
  await inTemporaryRoot(async (root) => {
    await writeFactoryConfigText(root, `concurrency = 2\n${"#".repeat(MAX_FACTORY_SETTINGS_BYTES)}`)
    await expect(loadFactoryConfig(root)).rejects.toThrow(
      `${factoryConfigPath(root)} is unreadable (${OVER_BOUND_CODE})`,
    )
  })
})

test("a settings link is read where it leads, and refused when that is not a regular file", async () => {
  await inTemporaryRoot(async (root) => {
    await mkdir(join(root, ".makina"))
    await symlink("/dev/null", factoryConfigPath(root))
    await expect(readFactoryConfigText(root)).rejects.toThrow(
      `${factoryConfigPath(root)} is unreadable (${NOT_REGULAR_FILE_CODE})`,
    )
    await rm(factoryConfigPath(root))
    await symlink(join(root, "absent.toml"), factoryConfigPath(root))
    expect(await loadFactoryConfig(root)).toEqual(parseFactoryConfig(""))
  })
})
