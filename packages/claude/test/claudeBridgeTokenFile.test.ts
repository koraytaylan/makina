import { expect, test } from "bun:test"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { BRIDGE_INSTANCE_PATTERN, BRIDGE_TOKEN_DIRECTORY } from "../src/bridgeProtocol.ts"
import {
  issueBridgeCredential,
  pruneStaleCredentials,
  removeBridgeCredential,
} from "../src/bridgeTokenFile.ts"

const scratch = scratchDirectories("claude-bridge-token-")

/** A process id no process holds: above the kernel's pid ceiling. */
const DEAD_PID = 4_194_305
/** The suffix of every hand-written instance name. */
const SUFFIX = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

test("two engines of one plugin root each write their own credential, so neither overwrites the other", async () => {
  const root = await scratch()
  const first = await issueBridgeCredential(root, process.ppid)
  const second = await issueBridgeCredential(root, process.pid)
  expect(first.instance).toMatch(BRIDGE_INSTANCE_PATTERN)
  expect(second.instance).not.toBe(first.instance)
  expect(await readFile(first.path, "utf8")).toBe(first.token)
  expect(await readFile(second.path, "utf8")).toBe(second.token)
})

test("a start prunes the credentials of exited engines and of its own pid, and keeps live engines' and foreign names", async () => {
  const root = await scratch()
  const directory = join(root, BRIDGE_TOKEN_DIRECTORY)
  const { instance } = await issueBridgeCredential(root, process.ppid)
  const names = [`${DEAD_PID}-${SUFFIX}`, `${process.pid}-${SUFFIX}`, "notes.txt"]
  await Promise.all(names.map((name) => writeFile(join(directory, name), "stale")))
  await pruneStaleCredentials(directory, process.pid)
  expect((await readdir(directory)).sort(compareCodeUnits)).toEqual(
    [instance, "notes.txt"].sort(compareCodeUnits),
  )
})

test("an engine removes its own credential when it unloads, and a second removal is not an error", async () => {
  const root = await scratch()
  const credential = await issueBridgeCredential(root, process.pid)
  await removeBridgeCredential(credential)
  await removeBridgeCredential(credential)
  expect(await readdir(join(root, BRIDGE_TOKEN_DIRECTORY))).toEqual([])
})
