import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import {
  CURRENT_SESSION_ID_KEY,
  INVOKING_SESSION_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { scratchInto } from "@makina/core/test/execution.ts"
import type {
  DialogConfirmOptions,
  KeymapCommand,
  ToastOptions,
} from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { registerStopCommand } from "../src/tuiStop.ts"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
/** The outcome each test awaits through {@link within}: the stop command settling. */
const STOP_COMMAND = "the stop command"
/** Directory prefix of each stop test's private `XDG_STATE_HOME`. */
const TUI_STOP_STATE_PREFIX = "makina-tui-stop-state-"

/** Directories the stop suites create; each test file drains them in its own `afterEach`. */
const stopScratchDirectories: string[] = []
const scratch = scratchInto(stopScratchDirectories, "makina-tui-stop-")

interface Session {
  id: string
  title: string
  status: "idle" | "running"
}

/** The fixture's family lookup: a configured throw, else the configured family or the session alone. */
function familyOf(
  options: Pick<Parameters<typeof fixture>[0], "families" | "familyThrows">,
  sessionId: string,
): string[] {
  if (options.familyThrows?.has(sessionId)) {
    throw new Error(`unknown session ${sessionId}`)
  }
  return options.families?.[sessionId] ?? [sessionId]
}

async function fixture(options: {
  sessions: Session[]
  confirm?: boolean
  git?: boolean
  /** Invoking directory overriding the fixture root, such as one that no longer exists. */
  directory?: string
  [CURRENT_SESSION_ID_KEY]?: string
  families?: Record<string, string[]>
  /** Session ids whose family lookup throws, as a host that no longer knows them would. */
  familyThrows?: ReadonlySet<string>
  /** Session ids whose host interrupt rejects. */
  rejectInterrupt?: ReadonlySet<string>
  /** Runs while the confirmation is open, as a target ending before the user confirms would. */
  whileConfirming?: () => Promise<void>
}): Promise<{
  root: string
  commands: Map<string, KeymapCommand>
  interrupts: string[]
  dialogs: DialogConfirmOptions[]
  completion: Promise<ToastOptions>
}> {
  const root = await scratch()
  if (options.git !== false) {
    await gitOk(root, ["init", "-q", "-b", "main"])
  }
  const commands = new Map<string, KeymapCommand>()
  const interrupts: string[] = []
  const dialogs: DialogConfirmOptions[] = []
  const completion = Promise.withResolvers<ToastOptions>()
  const directory = options.directory ?? root
  const context = {
    location: { directory },
    data: {
      location: { default: () => ({ directory }) },
      session: {
        list: () =>
          options.sessions.map((session) => ({
            id: session.id,
            title: session.title,
            location: { directory: root },
          })),
        status: (sessionId: string) =>
          options.sessions.find((session) => session.id === sessionId)?.status ?? "idle",
        family: (sessionId: string) => familyOf(options, sessionId),
      },
    },
    client: {
      session: {
        interrupt: (input: { [SESSION_ID_FIELD]: string }) => {
          interrupts.push(input.sessionID)
          if (options.rejectInterrupt?.has(input.sessionID)) {
            return Promise.reject(new Error(`host refused ${input.sessionID}`))
          }
          return Promise.resolve({})
        },
      },
    },
    keymap: {
      layer: (factory: () => { commands: KeymapCommand[] }) => {
        for (const command of factory().commands) {
          commands.set(command.id ?? "", command)
        }
      },
    },
    ui: {
      dialog: {
        confirm: async (input: DialogConfirmOptions) => {
          dialogs.push(input)
          await options.whileConfirming?.()
          return options.confirm ?? true
        },
      },
      toast: {
        show: (input: ToastOptions) => {
          completion.resolve(input)
        },
      },
      router: {
        current: () => {
          if (options.currentSessionID) {
            return { type: "session", [SESSION_ID_FIELD]: options.currentSessionID }
          }
          return { type: "home" }
        },
      },
    },
  } as unknown as TuiContext
  registerStopCommand(context)
  return { root, commands, interrupts, dialogs, completion: completion.promise }
}

async function liveRun(root: string, slug: string): Promise<string> {
  const slugDir = join(root, ".makina", "factory", slug)
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  return slugDir
}

/** Write a valid checkpoint naming the session family that invoked the run. */
async function runCheckpoint(root: string, slug: string, invokingSessionId: string): Promise<void> {
  const checkpoint: Checkpoint = {
    slug,
    phase: "running",
    [INVOKING_SESSION_ID_KEY]: invokingSessionId,
    planDir: join(root, "docs/plans", slug),
    baseBranch: "main",
    base: FIXTURE_BASE_OID,
    planBranch: "plan/a",
    integrationWorktree: root,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  }
  await writeFile(join(root, ".makina", "factory", slug, "state.json"), JSON.stringify(checkpoint))
}

export {
  fixture,
  liveRun,
  runCheckpoint,
  STOP_COMMAND,
  stopScratchDirectories,
  TUI_STOP_STATE_PREFIX,
}
