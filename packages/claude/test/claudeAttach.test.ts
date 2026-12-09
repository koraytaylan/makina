import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import process from "node:process"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { attach } from "../src/attach.ts"
import {
  ATTACH_SUPERSEDED_EXIT,
  ATTACHED_LINE,
  ENGINE_ATTACH_PATH,
  type HostRequest,
} from "../src/bridgeProtocol.ts"
import { PLUGIN_ROOT } from "../src/server.ts"
import { closeQueues, newQueue, okOrThrow } from "./claudeBridgeQueueHarness.ts"
import { clientStream, closeListeners, listening } from "./claudeEngineListenerHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("ea-")
const processes: Bun.Subprocess[] = []

afterEach(async () => {
  for (const child of processes.splice(0)) {
    child.kill("SIGKILL")
  }
  await closeListeners()
  await closeQueues()
})

/** The attach entry, as the mod starts it. */
const ATTACH_ENTRY = join(PLUGIN_ROOT, "packages", "claude", "src", "attach.ts")
/** Bounded wait for a line or an exit. */
const WAIT = { attempts: 4000, intervalMs: 5 }
const EXIT_BOUND_MS = 20_000
/** The exit code of an attach that could not connect. */
const FAILED_EXIT = 1

/** A notice request's payload. */
function notice(text: string) {
  return { kind: "notice" as const, text }
}

/** A listener over a fresh queue, with `backlog` queued before anything attaches. */
async function queuedListener(backlog: readonly string[] = []) {
  const queue = newQueue()
  const ids = backlog.map((text) => okOrThrow(queue.enqueue(notice(text)), "enqueue").id)
  const { endpoint, listener } = await listening(await scratch(), { subscribe: queue.subscribe })
  return { queue, ids, endpoint, listener }
}

/** An attach in this process, with each line it writes kept. */
function attached(socket: string, token: string = BRIDGE_TEST_TOKEN) {
  const lines: string[] = []
  const exit = attach(socket, token, (line) => {
    lines.push(line)
  })
  return { lines, exit }
}

/** The requests among `lines`, parsed; the attached line is none. */
function requestsIn(lines: readonly string[]): HostRequest[] {
  return lines.slice(1).map((line) => JSON.parse(line) as HostRequest)
}

/** The attach entry run as the mod runs it: the socket as its argument, the credential on its input. */
function attachProcess(socket: string, input: string) {
  const child = Bun.spawn([process.execPath, ATTACH_ENTRY, socket], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  processes.push(child)
  child.stdin.write(input)
  child.stdin.end()
  return child
}

test("an attach writes its attached line first, then the backlog and each later request, one line each", async () => {
  const { queue, ids, endpoint } = await queuedListener(["queued first", "queued second"])
  const { lines } = attached(endpoint.socket)
  expect(await pollUntil(() => lines.length > ids.length, WAIT)).toBe(true)
  const later = okOrThrow(queue.enqueue(notice("queued later")), "enqueue")
  expect(await pollUntil(() => lines.length > ids.length + 1, WAIT)).toBe(true)
  expect(lines[0]).toBe(`${ATTACHED_LINE}\n`)
  expect(lines.every((line) => line.endsWith("\n") && line.indexOf("\n") === line.length - 1)).toBe(
    true,
  )
  expect(requestsIn(lines)).toEqual([
    { id: ids[0] ?? "", payload: notice("queued first") },
    { id: ids[1] ?? "", payload: notice("queued second") },
    { id: later.id, payload: notice("queued later") },
  ])
})

test("an attach a newer one replaces ends with the superseded code, and one the server closes ends with 0", async () => {
  const { queue, endpoint } = await queuedListener()
  const older = attached(endpoint.socket)
  expect(await pollUntil(() => older.lines.length > 0, WAIT)).toBe(true)
  const newer = attached(endpoint.socket)
  expect(await within(older.exit, "the older attach", EXIT_BOUND_MS)).toBe(ATTACH_SUPERSEDED_EXIT)
  expect(await pollUntil(() => newer.lines.length > 0, WAIT)).toBe(true)
  await queue.close()
  expect(await within(newer.exit, "the newer attach", EXIT_BOUND_MS)).toBe(0)
})

test("an attach the server stops under ends with 0, never as superseded", async () => {
  const { endpoint, listener } = await queuedListener()
  const { lines, exit } = attached(endpoint.socket)
  expect(await pollUntil(() => lines.length > 0, WAIT)).toBe(true)
  await listener.close()
  expect(await within(exit, "the attach", EXIT_BOUND_MS)).toBe(0)
})

test("an attach with a wrong credential is refused by the server's name and writes nothing", async () => {
  const { endpoint } = await queuedListener(["never shown"])
  const { lines, exit } = attached(endpoint.socket, "wrong-token")
  await expect(exit).rejects.toThrow(
    `refused: the engine server at ${endpoint.socket} did not accept the connection`,
  )
  expect(lines).toEqual([])
})

test("the attach process reads its credential from its input, writes the attached line and each request, and ends 0 when the server closes", async () => {
  const { queue, ids, endpoint } = await queuedListener(["through the process"])
  const child = attachProcess(endpoint.socket, `${BRIDGE_TEST_TOKEN}\n`)
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let text = ""
  const readTwoLines = async (): Promise<void> => {
    const piece = await reader.read()
    text = `${text}${decoder.decode(piece.value, { stream: true })}`
    if (!piece.done && text.split("\n").length <= 2) {
      await readTwoLines()
    }
  }
  await within(readTwoLines(), "the attach process's first two lines")
  const [first, second] = text.split("\n")
  expect(first).toBe(ATTACHED_LINE)
  expect(JSON.parse(second ?? "")).toEqual({ id: ids[0], payload: notice("through the process") })
  await queue.close()
  expect(await within(child.exited, "the attach process", EXIT_BOUND_MS)).toBe(0)
})

test("the attach process ends with the superseded code when a newer attach takes its place", async () => {
  const { endpoint } = await queuedListener()
  const child = attachProcess(endpoint.socket, BRIDGE_TEST_TOKEN)
  const reader = child.stdout.getReader()
  expect((await reader.read()).done).toBe(false)
  await clientStream(endpoint.socket, ENGINE_ATTACH_PATH)
  expect(await within(child.exited, "the attach process", EXIT_BOUND_MS)).toBe(
    ATTACH_SUPERSEDED_EXIT,
  )
})

test("the attach process fails with why on its error stream: a refused credential, and no socket in its arguments", async () => {
  const { endpoint } = await queuedListener()
  const refused = attachProcess(endpoint.socket, "wrong-token\n")
  expect(await within(refused.exited, "the refused attach", EXIT_BOUND_MS)).toBe(FAILED_EXIT)
  expect(await new Response(refused.stderr).text()).toBe(
    `refused: the engine server at ${endpoint.socket} did not accept the connection\n`,
  )
  expect(await new Response(refused.stdout).text()).toBe("")
  const unaddressed = attachProcess("", `${BRIDGE_TEST_TOKEN}\n`)
  expect(await within(unaddressed.exited, "the unaddressed attach", EXIT_BOUND_MS)).toBe(
    FAILED_EXIT,
  )
  expect(await new Response(unaddressed.stderr).text()).toBe(
    "the engine server's socket is missing from the arguments\n",
  )
})
