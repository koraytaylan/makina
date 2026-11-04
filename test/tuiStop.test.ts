import { expect, test } from "bun:test"
import { mkdir, rm, utimes, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import type {
  DialogConfirmOptions,
  KeymapCommand,
  ToastOptions,
} from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import {
  approvalControlDir,
  approvalStopPath,
  liveApprovals,
  startApprovalControl,
} from "../src/approvalControl.ts"
import { stopRequestPath } from "../src/checkpoint.ts"
import { stopRequestReason } from "../src/checkpointStop.ts"
import { STOP_COMMAND_NAME } from "../src/commandText.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import {
  CURRENT_SESSION_ID_KEY,
  INVOKING_SESSION_ID_KEY,
  SESSION_ID_FIELD,
} from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { repositoryRoot } from "../src/gitRepository.ts"
import { registerStopCommand } from "../src/opencode/tuiStop.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import { MAX_SESSION_TITLE_LABEL, stopOutcome, stopTitle } from "../src/stopControl.ts"
import type { Checkpoint } from "../src/types.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
/** The outcome each test awaits through {@link within}: the stop command settling. */
const STOP_COMMAND = "the stop command"
/** Directory prefix of each stop test's private `XDG_STATE_HOME`. */
const TUI_STOP_STATE_PREFIX = "makina-tui-stop-state-"
/** One day: backdates a lock well past the factory's 30-minute stale age so its owner must be parsed. */
const STALE_LOCK_AGE_MS = 86_400_000
const FAILED_MARKER_PATTERN = /stop request failed for 0002-b: an unexpected error occurred/u
const UNREADABLE_STATE_DETAIL = /Makina runs \(state unreadable: a state path is not a directory\)/u
const UNREADABLE_STATE_OUTCOME =
  /stop request failed for Makina runs: state unreadable: a state path is not a directory/u
const UNREADABLE_REGISTRY_DETAIL =
  /plan approvals \(registry unreadable: a state path is not a directory\)/u
const UNREADABLE_REGISTRY_OUTCOME =
  /stop request failed for plan approvals: registry unreadable: a state path is not a directory/u

const scratch = scratchDirectories("makina-tui-stop-")

/** A failure carrying an errno code, as a Node file operation rejects with. */
const errnoError = (code: string): Error => Object.assign(new Error(`simulated ${code}`), { code })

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

test("the kill switch lists running sessions and interrupts them immediately after confirmation", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-b", title: "Unrelated chat", status: "running" },
      { id: "ses-c", title: "Reviewer", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"], "ses-b": ["ses-b"] },
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- Factory run\n")
  expect(h.dialogs[0]?.message).toContain("- Reviewer")
  expect(h.dialogs[0]?.message).not.toContain("ses-a")
  expect(h.dialogs[0]?.message).not.toContain("Unrelated chat")
  expect(h.dialogs[0]?.title).toBe("Stop 2 relevant running session(s)?")
  expect(h.commands.get("makina.stop")?.title).toBe("Makina stop relevant sessions and runs")
  expect(h.interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "ses-a",
    "ses-c",
  ])
  expect(toast.title).toBe("Makina stopped")
  expect(toast.variant).toBe("success")
  expect(toast.message).toContain("2 session(s) interrupted immediately")
})

test("cancelling the confirmation stops nothing", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    confirm: false,
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual([])
  expect(toast.message).toContain("Cancelled")
})

test("reports when nothing is running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    [CURRENT_SESSION_ID_KEY]: "ses-b",
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual([])
  expect(toast.message).toContain("Nothing relevant is running")
})

test("writes a stop marker for a live factory run before interrupting sessions", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.title).toBe("Stop 1 relevant running session(s) and 1 Makina run(s)?")
  expect(h.dialogs[0]?.message).toContain("Makina will request stops for: 0001-a")
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a")
})

test("writes a stop marker for a failed run under automatic repair, which holds no run lock", async () => {
  const h = await fixture({ sessions: [], [CURRENT_SESSION_ID_KEY]: "ses-a" })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "self-repair.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("Makina will request stops for: 0001-a")
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(toast.message).toContain("stop requested for 0001-a")
})

test("names only the Makina runs when no relevant session is running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    [CURRENT_SESSION_ID_KEY]: "ses-b",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.title).toBe("Stop 1 Makina run(s)?")
  expect(h.interrupts).toEqual([])
})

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

test("interrupts a live run's session family outside the current session family", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-idle", title: "Idle chat", status: "idle" },
      { id: "ses-run", title: "Run driver", status: "idle" },
      { id: "ses-role", title: "Developer", status: "running" },
      { id: "ses-other", title: "Unrelated chat", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-idle",
    families: { "ses-run": ["ses-run", "ses-role"] },
  })
  await liveRun(h.root, "0001-a")
  await runCheckpoint(h.root, "0001-a", "ses-run")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- Developer")
  expect(h.dialogs[0]?.message).not.toContain("ses-role")
  expect(h.dialogs[0]?.message).not.toContain("Unrelated chat")
  expect(h.interrupts).toEqual(["ses-role"])
  expect(toast.message).toBe("1 session(s) interrupted immediately; stop requested for 0001-a")
  expect(toast.variant).toBe("success")
})

test("a run family the host cannot expand still interrupts the run's invoking session", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-idle", title: "Idle chat", status: "idle" },
      { id: "ses-run", title: "Run driver", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-idle",
    familyThrows: new Set(["ses-run"]),
  })
  await liveRun(h.root, "0001-a")
  await runCheckpoint(h.root, "0001-a", "ses-run")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- Run driver")
  expect(h.dialogs[0]?.message).toContain(
    "0001-a (sessions could not be identified: an unexpected error occurred)",
  )
  expect(h.interrupts).toEqual(["ses-run"])
  // The run's role sessions could not be identified, so the stop is only partial.
  expect(toast.variant).toBe("error")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.message).toContain(
    "sessions that could not be identified for 0001-a: an unexpected error occurred",
  )
})

test("an unexpandable current session family is named as a partial stop", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Current chat", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    familyThrows: new Set(["ses-a"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.message).toContain(
    "sessions that could not be identified for current session: an unexpected error occurred",
  )
})

test("an unlistable run state directory is named as a failed stop instead of nothing running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    [CURRENT_SESSION_ID_KEY]: "ses-b",
  })
  // A file where the state directory belongs makes the listing fail with ENOTDIR.
  await mkdir(join(h.root, ".makina"), { recursive: true })
  await writeFile(join(h.root, ".makina", "factory"), "not a directory\n")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toMatch(UNREADABLE_STATE_DETAIL)
  expect(h.interrupts).toEqual([])
  expect(toast.variant).toBe("error")
  expect(toast.title).toBe("Makina stop failed")
  expect(toast.message).toMatch(UNREADABLE_STATE_OUTCOME)
})

test("an unreadable checkpoint of a live run is named in the confirmation and outcome", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  const slugDir = await liveRun(h.root, "0001-a")
  await writeFile(join(slugDir, "state.json"), "not json\n")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain(
    "0001-a (sessions could not be identified: an unexpected error occurred)",
  )
  // The marker still fails toward stopping even though the run's sessions are unknown.
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a")
  expect(toast.message).toContain(
    "sessions that could not be identified for 0001-a: an unexpected error occurred",
  )
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("names only the runs whose stop marker was written and the cause of each failed marker", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  await liveRun(h.root, "0001-a")
  await liveRun(h.root, "0002-b")
  // A directory at the marker path makes this one marker write fail while its lock stays live.
  await mkdir(stopRequestPath(h.root, "0002-b"))
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a;")
  expect(toast.message).not.toContain("stop requested for 0001-a, 0002-b")
  expect(toast.message).toMatch(FAILED_MARKER_PATTERN)
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("a plan approval proving in the background is named and receives its stop marker", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
    })
    const root = await repositoryRoot(h.root)
    const control = await startApprovalControl(
      root,
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      const [approval] = await liveApprovals(root)
      if (!approval) {
        throw new Error("approval is not registered")
      }
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop 1 plan approval(s)?")
      expect(h.dialogs[0]?.message).toContain("plan approval plans/test-approval")
      expect(await Bun.file(approvalStopPath(root, approval.token)).exists()).toBe(true)
      expect(toast.message).toContain("stop requested for plan approval plans/test-approval")
      expect(toast.variant).toBe("success")
    } finally {
      await control.dispose()
    }
  })
})

test("an unreadable approval registry is named as a failed stop instead of nothing running", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
    })
    // A file where the approval registry belongs makes its listing fail with ENOTDIR.
    const registry = approvalControlDir(await repositoryIdentity(h.root))
    await mkdir(dirname(registry), { recursive: true })
    await writeFile(registry, "not a directory\n")
    h.commands.get("makina.stop")?.run()
    const toast = await within(h.completion, STOP_COMMAND)
    expect(h.dialogs[0]?.message).toMatch(UNREADABLE_REGISTRY_DETAIL)
    expect(h.interrupts).toEqual([])
    expect(toast.variant).toBe("error")
    expect(toast.message).toMatch(UNREADABLE_REGISTRY_OUTCOME)
  })
})

test("the confirmation title names every non-empty stop scope", () => {
  expect(stopTitle({ sessions: 2, runs: 0, approvals: 0 })).toBe(
    "Stop 2 relevant running session(s)?",
  )
  expect(stopTitle({ sessions: 0, runs: 1, approvals: 0 })).toBe("Stop 1 Makina run(s)?")
  expect(stopTitle({ sessions: 0, runs: 0, approvals: 1 })).toBe("Stop 1 plan approval(s)?")
  expect(stopTitle({ sessions: 0, runs: 2, approvals: 1 })).toBe(
    "Stop 2 Makina run(s) and 1 plan approval(s)?",
  )
  expect(stopTitle({ sessions: 3, runs: 0, approvals: 2 })).toBe(
    "Stop 3 relevant running session(s) and 2 plan approval(s)?",
  )
  expect(stopTitle({ sessions: 3, runs: 2, approvals: 1 })).toBe(
    "Stop 3 relevant running session(s), 2 Makina run(s) and 1 plan approval(s)?",
  )
})

test("a live run and a background plan approval are both named in the confirmation title", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
    })
    const root = await repositoryRoot(h.root)
    await liveRun(root, "0001-a")
    const control = await startApprovalControl(
      root,
      new AbortController().signal,
      "plans/test-approval",
    )
    try {
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop 1 Makina run(s) and 1 plan approval(s)?")
      expect(await stopRequestReason(root, "0001-a")).toBe(
        `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
      )
      expect(toast.variant).toBe("success")
    } finally {
      await control.dispose()
    }
  })
})

test("a corrupt stale run lock still receives a stop marker and never blocks interrupts", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  await liveRun(h.root, "0001-a")
  const corruptDir = join(h.root, ".makina", "factory", "0002-corrupt")
  await mkdir(corruptDir, { recursive: true })
  const lock = join(corruptDir, "run.lock")
  await writeFile(lock, "not json\n")
  const stale = new Date(Date.now() - STALE_LOCK_AGE_MS)
  await utimes(lock, stale, stale)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("0002-corrupt (lock unverified:")
  expect(h.interrupts).toEqual(["ses-a"])
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
  // An indeterminate lock fails toward stopping: its run may still be live.
  expect(await stopRequestReason(h.root, "0002-corrupt")).toBe(
    `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
  )
  expect(toast.message).toBe(
    "1 session(s) interrupted immediately; stop requested for 0001-a, 0002-corrupt",
  )
  expect(toast.variant).toBe("success")
})

test("outside a git repository the relevant sessions are still interrupted", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    git: false,
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(h.dialogs[0]?.message).not.toContain("Makina will request stops")
  expect(toast.title).toBe("Makina stopped")
  expect(toast.message).toBe("1 session(s) interrupted immediately")
})

test("a rejected repository probe still interrupts the relevant sessions and names the unresolved runs and approvals", async () => {
  const missing = join(fixtureScratchRoot(), "makina-tui-stop-missing", "deleted-worktree")
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    directory: missing,
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(h.dialogs[0]?.title).toBe(
    "Stop 1 relevant running session(s), 1 Makina run(s) and 1 plan approval(s)?",
  )
  expect(h.dialogs[0]?.message).toContain("Makina runs (repository unresolved: ")
  expect(h.dialogs[0]?.message).toContain("plan approvals (repository unresolved: ")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
  expect(toast.message).toContain("1 session(s) interrupted immediately")
  expect(toast.message).toContain("stop request failed for Makina runs: repository unresolved: ")
  expect(toast.message).toContain("stop request failed for plan approvals: repository unresolved: ")
})

test("a session without a title is named as an untitled session, never by its id", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-u", title: "", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-u"] },
    rejectInterrupt: new Set(["ses-u"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("- an untitled session")
  expect(toast.message).toContain(
    "interrupt failed for an untitled session: an unexpected error occurred",
  )
  expect(h.dialogs[0]?.message).not.toContain("ses-u")
})

test("a multi-line session title is flattened to one bounded confirmation entry", async () => {
  const title = `Factory\nrun ${"x".repeat(MAX_SESSION_TITLE_LABEL)}`
  const h = await fixture({
    sessions: [{ id: "ses-a", title, status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
  })
  h.commands.get("makina.stop")?.run()
  await within(h.completion, STOP_COMMAND)
  const entries = (h.dialogs[0]?.message ?? "").split("\n").filter((line) => line.startsWith("- "))
  expect(entries).toHaveLength(1)
  expect(entries[0]).toStartWith("- Factory run x")
  expect(entries[0]?.length).toBeLessThanOrEqual(MAX_SESSION_TITLE_LABEL + "- ".length)
})

test("a rejected interrupt is named with its cause while the other sessions still stop", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-c", title: "Reviewer", status: "running" },
    ],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"] },
    rejectInterrupt: new Set(["ses-c"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "ses-a",
    "ses-c",
  ])
  expect(toast.message).toContain("1 session(s) interrupted immediately")
  expect(toast.message).toContain("interrupt failed for Reviewer: an unexpected error occurred")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("the stop outcome reports total failure with every rejected operation's cause", () => {
  const outcome = stopOutcome(
    [
      { label: "0001-a", result: { status: "rejected", reason: errnoError("EACCES") } },
      { label: "0002-b", result: { status: "rejected", reason: errnoError("ENOSPC") } },
    ],
    [{ label: "ses-a", result: { status: "rejected", reason: "gone" } }],
  )
  expect(outcome).toEqual({
    title: "Makina stop failed",
    message:
      "0 session(s) interrupted immediately; stop request failed for 0001-a: permission was denied; stop request failed for 0002-b: the disk is full; interrupt failed for ses-a: an unexpected error occurred",
    variant: "error",
  })
})

test("a run that ended while the confirmation was open is reported as already finished, not failed", async () => {
  let root = ""
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    [CURRENT_SESSION_ID_KEY]: "ses-a",
    whileConfirming: () => rm(join(root, ".makina", "factory", "0001-a", "run.lock")),
  })
  ;({ root } = h)
  await liveRun(h.root, "0001-a")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion, STOP_COMMAND)
  expect(h.dialogs[0]?.message).toContain("0001-a")
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(false)
  expect(toast).toEqual({
    title: "Makina stopped",
    message: "1 session(s) interrupted immediately; already finished: 0001-a",
    variant: "success",
  })
})

test("a plan approval that finished while the confirmation was open is reported as already finished", async () => {
  await withStateHome(TUI_STOP_STATE_PREFIX, async () => {
    let dispose: () => Promise<void> = () => Promise.resolve()
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      [CURRENT_SESSION_ID_KEY]: "ses-b",
      whileConfirming: () => dispose(),
    })
    const root = await repositoryRoot(h.root)
    const control = await startApprovalControl(
      root,
      new AbortController().signal,
      "plans/test-approval",
    )
    dispose = () => control.dispose()
    try {
      const [approval] = await liveApprovals(root)
      if (!approval) {
        throw new Error("approval is not registered")
      }
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion, STOP_COMMAND)
      expect(h.dialogs[0]?.title).toBe("Stop 1 plan approval(s)?")
      expect(toast).toEqual({
        title: "Makina stopped",
        message:
          "0 session(s) interrupted immediately; already finished: plan approval plans/test-approval",
        variant: "success",
      })
    } finally {
      await control.dispose()
    }
  })
})

test("an already-finished target counts as neither success nor failure in the stop outcome", () => {
  const finished = { status: "rejected", reason: new Error("no active Makina run") } as const
  expect(
    stopOutcome(
      [
        { label: "0001-a", result: finished, ended: true },
        { label: "0002-b", result: { status: "rejected", reason: errnoError("EACCES") } },
      ],
      [],
    ),
  ).toEqual({
    title: "Makina stop failed",
    message:
      "0 session(s) interrupted immediately; already finished: 0001-a; stop request failed for 0002-b: permission was denied",
    variant: "error",
  })
  // A fulfilled request is never reclassified, even when flagged.
  expect(
    stopOutcome(
      [{ label: "0001-a", result: { status: "fulfilled", value: undefined }, ended: true }],
      [],
    ).message,
  ).toBe("0 session(s) interrupted immediately; stop requested for 0001-a")
})
