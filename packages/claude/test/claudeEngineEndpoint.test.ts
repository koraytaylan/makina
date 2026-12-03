import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import process from "node:process"
import { compareCodeUnits } from "@makina/core/compare.ts"
import {
  PERMISSION_MODULUS,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
} from "@makina/core/fsPath.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import {
  claimEndpoint,
  endpointOf,
  endpointsFor,
  MAX_SOCKET_PATH_BYTES,
  releaseEndpoint,
} from "../src/engineEndpoint.ts"

const scratch = scratchDirectories("ee-")

/** A process id no process holds: above every kernel's pid ceiling. */
const DEAD_PID = 4_194_305
/** The Claude Code process the fixture servers serve. */
const CLAUDE_PID = 4242
const KEY = { claudePid: CLAUDE_PID, pluginRoot: "/plugins/makina" }
/** A directory name's digest that is no plugin root's here. */
const OTHER_DIGEST = "bbbbbb"

/** The permission bits of `path`. */
async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode % PERMISSION_MODULUS
}

/** The names under `root`, in code-unit order. */
async function namesIn(root: string): Promise<string[]> {
  return (await readdir(root)).sort(compareCodeUnits)
}

test("two servers of one Claude Code process and plugin each claim a directory of their own, private to the user, with a credential of their own", async () => {
  const root = await scratch()
  const first = await claimEndpoint(root, KEY, process.ppid)
  const second = await claimEndpoint(root, KEY, process.pid)
  expect(first.endpoint).toEqual(endpointOf(root, KEY, process.ppid))
  expect(second.endpoint.directory).not.toBe(first.endpoint.directory)
  expect(second.token).not.toBe(first.token)
  expect(await readFile(first.endpoint.credential, "utf8")).toBe(first.token)
  expect(await readFile(second.endpoint.credential, "utf8")).toBe(second.token)
  expect(await modeOf(first.endpoint.directory)).toBe(PRIVATE_DIRECTORY_MODE)
  expect(await modeOf(first.endpoint.credential)).toBe(PRIVATE_FILE_MODE)
  const offered = (await endpointsFor(root, KEY)).map((endpoint) => endpoint.directory)
  expect(offered.sort(compareCodeUnits)).toEqual(
    [first.endpoint.directory, second.endpoint.directory].sort(compareCodeUnits),
  )
})

test("a claim prunes the directories of exited servers and of an earlier server under its own pid, and keeps live servers' and foreign names", async () => {
  const root = await scratch()
  const live = await claimEndpoint(root, KEY, process.ppid)
  const stale = [`${CLAUDE_PID}-${DEAD_PID}-${OTHER_DIGEST}`, `7-${process.pid}-${OTHER_DIGEST}`]
  await Promise.all(stale.map((name) => mkdir(join(root, name))))
  await writeFile(join(root, stale[0] ?? "", "key"), "stale")
  await writeFile(join(root, "notes.txt"), "kept")
  await mkdir(join(root, `${CLAUDE_PID}-${DEAD_PID}`))
  const own = await claimEndpoint(root, KEY, process.pid)
  expect(await namesIn(root)).toEqual(
    [
      basename(live.endpoint.directory),
      basename(own.endpoint.directory),
      "notes.txt",
      `${CLAUDE_PID}-${DEAD_PID}`,
    ].sort(compareCodeUnits),
  )
})

test("a relay is offered only the servers of its own Claude Code process and plugin code, and a missing root offers none", async () => {
  const root = await scratch()
  const own = await claimEndpoint(root, KEY, process.pid)
  await claimEndpoint(root, { ...KEY, claudePid: CLAUDE_PID + 1 }, process.ppid)
  await mkdir(join(root, `${CLAUDE_PID}-${process.ppid}-${OTHER_DIGEST}`))
  expect(await endpointsFor(root, KEY)).toEqual([own.endpoint])
  expect(await endpointsFor(root, { ...KEY, pluginRoot: "/plugins/other" })).toEqual([])
  expect(await endpointsFor(join(root, "missing"), KEY)).toEqual([])
})

test("a socket path longer than the bound is refused by name, with what to set, and nothing is created", async () => {
  const root = join(await scratch(), "x".repeat(MAX_SOCKET_PATH_BYTES))
  const { socket } = endpointOf(root, KEY, process.pid)
  await expect(claimEndpoint(root, KEY, process.pid)).rejects.toThrow(
    `refused: the engine server's socket path ${socket} is longer than ${MAX_SOCKET_PATH_BYTES} bytes; set XDG_STATE_HOME to a shorter directory`,
  )
  expect(existsSync(root)).toBe(false)
})

test("a server releases its own directory with its socket and credential, and a second release is not an error", async () => {
  const root = await scratch()
  const kept = await claimEndpoint(root, KEY, process.ppid)
  const { endpoint } = await claimEndpoint(root, KEY, process.pid)
  await writeFile(endpoint.socket, "")
  await releaseEndpoint(endpoint)
  await releaseEndpoint(endpoint)
  expect(await namesIn(root)).toEqual([basename(kept.endpoint.directory)])
})
