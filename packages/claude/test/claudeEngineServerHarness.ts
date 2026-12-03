/**
 * Harness of the suites that start the real engine server: the detached entry run as a child of the
 * test, in a state home of its own, with what it reports on its ready pipe.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { Readable } from "node:stream"
import { XDG_STATE_HOME_KEY } from "@makina/core/externalKeys.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { within } from "@makina/core/test/timing.ts"
import { type EngineEndpoint, endpointOf, engineRoot } from "../src/engineEndpoint.ts"
import { PLUGIN_ROOT } from "../src/server.ts"
import { PROJECT_DIR_VARIABLE } from "./claudeMcpHarness.ts"

/** The server's entry, as a relay starts it. */
const SERVER_ENTRY = join(PLUGIN_ROOT, "packages", "claude", "src", "server.ts")
/** The descriptor the server reports on. */
const READY_FD = 3
/** Bound on a server's report and on its exit, so a hung server fails a test instead of stalling it. */
const SERVER_BOUND_MS = 20_000
const SESSION_VARIABLE = "CLAUDE_CODE_SESSION_ID"

/** How one server is started. */
interface ServerStartOptions {
  /** The state home the server runs under. */
  readonly stateHome: string
  /** The project it serves; none starts it without CLAUDE_PROJECT_DIR. */
  readonly project?: string
  /** The Claude Code process it serves; the test's own process by default. */
  readonly claudePid?: number
  /** The server's arguments in place of the Claude Code pid and the ready descriptor. */
  readonly argv?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

/** One started server: its process, what it reported and where it lives. */
interface StartedServer {
  readonly child: ChildProcess
  /** The first line on the ready pipe: the ready line, or why the server could not start. */
  readonly report: string
  readonly root: string
  readonly endpoint: EngineEndpoint
  /** Resolves with the exit code once the server has exited. */
  readonly exited: Promise<number | null>
}

const children: ChildProcess[] = []

/** The directory of engine servers under `stateHome`, as a server running there computes it. */
function engineRootUnder(stateHome: string): Promise<string> {
  return withEnv({ [XDG_STATE_HOME_KEY]: stateHome }, () => Promise.resolve(engineRoot()))
}

/** The whole of what a server writes on its ready pipe. */
function reportOf(child: ChildProcess): Promise<string> {
  const pipe = child.stdio[READY_FD] as Readable
  return new Promise<string>((resolve) => {
    let text = ""
    pipe.setEncoding("utf8")
    pipe.on("data", (piece: string) => {
      text = `${text}${piece}`
    })
    pipe.once("end", () => resolve(text))
    pipe.once("error", () => resolve(text))
  })
}

/** The environment of a started server: the test's, with its own state home and project. */
function serverEnvironment(options: ServerStartOptions): Record<string, string | undefined> {
  const { [PROJECT_DIR_VARIABLE]: _project, ...inherited } = Bun.env
  const environment: Record<string, string | undefined> = {
    ...inherited,
    [XDG_STATE_HOME_KEY]: options.stateHome,
    [SESSION_VARIABLE]: "engine-server-session",
    ...options.env,
  }
  if (options.project !== undefined) {
    environment[PROJECT_DIR_VARIABLE] = options.project
  }
  return environment
}

/** Starts the real server entry and resolves once it has reported, ready or not. */
async function startEngineServer(options: ServerStartOptions): Promise<StartedServer> {
  const claudePid = options.claudePid ?? process.pid
  const child = spawn(
    process.execPath,
    [SERVER_ENTRY, ...(options.argv ?? [String(claudePid), String(READY_FD)])],
    { env: serverEnvironment(options), stdio: ["ignore", "ignore", "ignore", "pipe"] },
  )
  children.push(child)
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code))
  })
  const report = await within(reportOf(child), "the server's report", SERVER_BOUND_MS)
  const root = await engineRootUnder(options.stateHome)
  const endpoint = endpointOf(root, { claudePid, pluginRoot: PLUGIN_ROOT }, child.pid ?? 0)
  return { child, report: report.split("\n", 1)[0] ?? "", root, endpoint, exited }
}

/** The server directories left under `root`; a root that was never made holds none. */
async function serverDirectories(root: string): Promise<string[]> {
  return (await unlessMissing(readdir(root))) ?? []
}

/** Kills every server a test started that still runs; each was started by this process. */
function killServers(): void {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
    }
  }
}

export type { StartedServer }
export { killServers, SERVER_BOUND_MS, serverDirectories, startEngineServer }
