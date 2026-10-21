import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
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
import { stopRequestPath, stopRequestReason } from "../src/checkpoint.ts"
import { gitOk, repositoryRoot } from "../src/git.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import { registerStopCommand, stopOutcome, stopTitle } from "../src/tuiStop.ts"
import type { Checkpoint } from "../src/types.ts"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
const dirs: string[] = []
/** One day: backdates a lock well past the factory's 30-minute stale age so its owner must be parsed. */
const STALE_LOCK_AGE_MS = 86_400_000
const FAILED_MARKER_PATTERN = /stop marker failed for 0002-b: .*EISDIR/u
const UNREADABLE_STATE_DETAIL = /Makina runs \(state unreadable: .*ENOTDIR/u
const UNREADABLE_STATE_OUTCOME = /stop marker failed for Makina runs: .*ENOTDIR/u
const UNREADABLE_REGISTRY_DETAIL = /plan approvals \(registry unreadable: .*ENOTDIR/u
const UNREADABLE_REGISTRY_OUTCOME =
  /stop marker failed for plan approvals: .*approval registry unreadable/u

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

interface Session {
  id: string
  title: string
  status: "idle" | "running"
}

async function fixture(options: {
  sessions: Session[]
  confirm?: boolean
  git?: boolean
  /** Invoking directory overriding the fixture root, such as one that no longer exists. */
  directory?: string
  currentSessionID?: string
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
  const root = await mkdtemp(join(tmpdir(), "makina-tui-stop-"))
  dirs.push(root)
  if (options.git !== false) await gitOk(root, ["init", "-q", "-b", "main"])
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
        family: (sessionId: string) => {
          if (options.familyThrows?.has(sessionId)) throw new Error(`unknown session ${sessionId}`)
          return options.families?.[sessionId] ?? [sessionId]
        },
      },
    },
    client: {
      session: {
        interrupt: (input: { sessionID: string }) => {
          interrupts.push(input.sessionID)
          return options.rejectInterrupt?.has(input.sessionID)
            ? Promise.reject(new Error(`host refused ${input.sessionID}`))
            : Promise.resolve({})
        },
      },
    },
    keymap: {
      layer: (factory: () => { commands: KeymapCommand[] }) => {
        for (const command of factory().commands) commands.set(command.id ?? "", command)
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
        current: () =>
          options.currentSessionID
            ? { type: "session", sessionID: options.currentSessionID }
            : { type: "home" },
      },
    },
  } as unknown as TuiContext
  registerStopCommand(context)
  return { root, commands, interrupts, dialogs, completion: completion.promise }
}

function within<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for the stop command")),
      timeoutMs,
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

test("the kill switch lists running sessions and interrupts them immediately after confirmation", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-b", title: "Unrelated chat", status: "running" },
      { id: "ses-c", title: "Reviewer", status: "running" },
    ],
    currentSessionID: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"], "ses-b": ["ses-b"] },
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toContain("Factory run (ses-a)")
  expect(h.dialogs[0]?.message).toContain("Reviewer (ses-c)")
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
    currentSessionID: "ses-a",
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.interrupts).toEqual([])
  expect(toast.message).toContain("Cancelled")
})

test("reports when nothing is running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    currentSessionID: "ses-b",
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.interrupts).toEqual([])
  expect(toast.message).toContain("Nothing relevant is running")
})

test("writes a stop marker for a live factory run before interrupting sessions", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.title).toBe("Stop 1 relevant running session(s) and 1 Makina run(s)?")
  expect(h.dialogs[0]?.message).toContain("Makina stop markers will be written for: 0001-a")
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    "stop requested from the /makina-stop kill switch",
  )
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a")
})

test("names only the Makina runs when no relevant session is running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    currentSessionID: "ses-b",
  })
  const slugDir = join(h.root, ".makina", "factory", "0001-a")
  await mkdir(slugDir, { recursive: true })
  await writeFile(join(slugDir, "run.lock"), `${JSON.stringify({ pid: process.pid })}\n`)
  h.commands.get("makina.stop")?.run()
  await within(h.completion)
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
async function runCheckpoint(root: string, slug: string, invokingSessionID: string): Promise<void> {
  const checkpoint: Checkpoint = {
    slug,
    phase: "running",
    invokingSessionID,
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
    currentSessionID: "ses-idle",
    families: { "ses-run": ["ses-run", "ses-role"] },
  })
  await liveRun(h.root, "0001-a")
  await runCheckpoint(h.root, "0001-a", "ses-run")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toContain("Developer (ses-role)")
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
    currentSessionID: "ses-idle",
    familyThrows: new Set(["ses-run"]),
  })
  await liveRun(h.root, "0001-a")
  await runCheckpoint(h.root, "0001-a", "ses-run")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toContain("Run driver (ses-run)")
  expect(h.dialogs[0]?.message).toContain(
    "0001-a (session family unresolved: unknown session ses-run)",
  )
  expect(h.interrupts).toEqual(["ses-run"])
  // The run's role sessions could not be identified, so the stop is only partial.
  expect(toast.variant).toBe("error")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.message).toContain("session family unresolved for 0001-a: unknown session ses-run")
})

test("an unexpandable current session family is named as a partial stop", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Current chat", status: "running" }],
    currentSessionID: "ses-a",
    familyThrows: new Set(["ses-a"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.message).toContain(
    "session family unresolved for current session: unknown session ses-a",
  )
})

test("an unlistable run state directory is named as a failed stop instead of nothing running", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
    currentSessionID: "ses-b",
  })
  // A file where the state directory belongs makes the listing fail with ENOTDIR.
  await mkdir(join(h.root, ".makina"), { recursive: true })
  await writeFile(join(h.root, ".makina", "factory"), "not a directory\n")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toMatch(UNREADABLE_STATE_DETAIL)
  expect(h.interrupts).toEqual([])
  expect(toast.variant).toBe("error")
  expect(toast.title).toBe("Makina stop failed")
  expect(toast.message).toMatch(UNREADABLE_STATE_OUTCOME)
})

test("an unreadable checkpoint of a live run is named in the confirmation and outcome", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
  })
  const slugDir = await liveRun(h.root, "0001-a")
  await writeFile(join(slugDir, "state.json"), "not json\n")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toContain(
    "0001-a (session family unresolved: refused: invalid factory checkpoint",
  )
  // The marker still fails toward stopping even though the run's sessions are unknown.
  expect(await stopRequestReason(h.root, "0001-a")).toBe(
    "stop requested from the /makina-stop kill switch",
  )
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a")
  expect(toast.message).toContain(
    "session family unresolved for 0001-a: refused: invalid factory checkpoint",
  )
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("names only the runs whose stop marker was written and the cause of each failed marker", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
  })
  await liveRun(h.root, "0001-a")
  await liveRun(h.root, "0002-b")
  // A directory at the marker path makes this one marker write fail while its lock stays live.
  await mkdir(stopRequestPath(h.root, "0002-b"))
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(toast.message).toContain("stop requested for 0001-a;")
  expect(toast.message).not.toContain("stop requested for 0001-a, 0002-b")
  expect(toast.message).toMatch(FAILED_MARKER_PATTERN)
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("a plan approval proving in the background is named and receives its stop marker", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateHome = await mkdtemp(join(tmpdir(), "makina-tui-stop-state-"))
  dirs.push(stateHome)
  process.env.XDG_STATE_HOME = stateHome
  try {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      currentSessionID: "ses-b",
    })
    const root = await repositoryRoot(h.root)
    const control = await startApprovalControl(root, new AbortController().signal)
    try {
      const [approval] = await liveApprovals(root)
      if (!approval) throw new Error("approval is not registered")
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion)
      expect(h.dialogs[0]?.title).toBe("Stop 1 plan approval(s)?")
      expect(h.dialogs[0]?.message).toContain(`plan approval ${approval.token}`)
      expect(await Bun.file(approvalStopPath(root, approval.token)).exists()).toBe(true)
      expect(toast.message).toContain(`stop requested for plan approval ${approval.token}`)
      expect(toast.variant).toBe("success")
    } finally {
      await control.dispose()
    }
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

test("an unreadable approval registry is named as a failed stop instead of nothing running", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateHome = await mkdtemp(join(tmpdir(), "makina-tui-stop-state-"))
  dirs.push(stateHome)
  process.env.XDG_STATE_HOME = stateHome
  try {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      currentSessionID: "ses-b",
    })
    // A file where the approval registry belongs makes its listing fail with ENOTDIR.
    const registry = approvalControlDir(await repositoryIdentity(h.root))
    await mkdir(dirname(registry), { recursive: true })
    await writeFile(registry, "not a directory\n")
    h.commands.get("makina.stop")?.run()
    const toast = await within(h.completion)
    expect(h.dialogs[0]?.message).toMatch(UNREADABLE_REGISTRY_DETAIL)
    expect(h.interrupts).toEqual([])
    expect(toast.variant).toBe("error")
    expect(toast.message).toMatch(UNREADABLE_REGISTRY_OUTCOME)
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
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
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateHome = await mkdtemp(join(tmpdir(), "makina-tui-stop-state-"))
  dirs.push(stateHome)
  process.env.XDG_STATE_HOME = stateHome
  try {
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      currentSessionID: "ses-b",
    })
    const root = await repositoryRoot(h.root)
    await liveRun(root, "0001-a")
    const control = await startApprovalControl(root, new AbortController().signal)
    try {
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion)
      expect(h.dialogs[0]?.title).toBe("Stop 1 Makina run(s) and 1 plan approval(s)?")
      expect(await stopRequestReason(root, "0001-a")).toBe(
        "stop requested from the /makina-stop kill switch",
      )
      expect(toast.variant).toBe("success")
    } finally {
      await control.dispose()
    }
  } finally {
    if (previousStateHome === undefined) {
      delete process.env.XDG_STATE_HOME
    } else {
      process.env.XDG_STATE_HOME = previousStateHome
    }
  }
})

test("a corrupt stale run lock still receives a stop marker and never blocks interrupts", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
  })
  await liveRun(h.root, "0001-a")
  const corruptDir = join(h.root, ".makina", "factory", "0002-corrupt")
  await mkdir(corruptDir, { recursive: true })
  const lock = join(corruptDir, "run.lock")
  await writeFile(lock, "not json\n")
  const stale = new Date(Date.now() - STALE_LOCK_AGE_MS)
  await utimes(lock, stale, stale)
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toContain("0002-corrupt (lock unverified:")
  expect(h.interrupts).toEqual(["ses-a"])
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
  // An indeterminate lock fails toward stopping: its run may still be live.
  expect(await stopRequestReason(h.root, "0002-corrupt")).toBe(
    "stop requested from the /makina-stop kill switch",
  )
  expect(toast.message).toBe(
    "1 session(s) interrupted immediately; stop requested for 0001-a, 0002-corrupt",
  )
  expect(toast.variant).toBe("success")
})

test("outside a git repository the relevant sessions are still interrupted", async () => {
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
    git: false,
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(h.dialogs[0]?.message).not.toContain("Makina stop markers")
  expect(toast.title).toBe("Makina stopped")
  expect(toast.message).toBe("1 session(s) interrupted immediately")
})

test("a rejected repository probe still interrupts the relevant sessions and names the unresolved runs", async () => {
  const missing = join(tmpdir(), "makina-tui-stop-missing", "deleted-worktree")
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
    directory: missing,
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.interrupts).toEqual(["ses-a"])
  expect(h.dialogs[0]?.title).toBe("Stop 1 relevant running session(s) and 1 Makina run(s)?")
  expect(h.dialogs[0]?.message).toContain("Makina runs (repository unresolved: ")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
  expect(toast.message).toContain("1 session(s) interrupted immediately")
  expect(toast.message).toContain(
    "stop marker failed for Makina runs: Makina repository unresolved: ",
  )
})

test("a rejected interrupt is named with its cause while the other sessions still stop", async () => {
  const h = await fixture({
    sessions: [
      { id: "ses-a", title: "Factory run", status: "running" },
      { id: "ses-c", title: "Reviewer", status: "running" },
    ],
    currentSessionID: "ses-a",
    families: { "ses-a": ["ses-a", "ses-c"] },
    rejectInterrupt: new Set(["ses-c"]),
  })
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
    "ses-a",
    "ses-c",
  ])
  expect(toast.message).toContain("1 session(s) interrupted immediately")
  expect(toast.message).toContain("interrupt failed for Reviewer (ses-c): host refused ses-c")
  expect(toast.title).toBe("Makina partially stopped")
  expect(toast.variant).toBe("error")
})

test("the stop outcome reports total failure and never counts a missing result as success", () => {
  const outcome = stopOutcome(
    [
      { label: "0001-a", result: { status: "rejected", reason: new Error("EACCES") } },
      { label: "0002-b", result: undefined },
    ],
    [{ label: "ses-a", result: { status: "rejected", reason: "gone" } }],
  )
  expect(outcome).toEqual({
    title: "Makina stop failed",
    message:
      "0 session(s) interrupted immediately; stop marker failed for 0001-a: EACCES; stop marker failed for 0002-b: no result was reported; interrupt failed for ses-a: gone",
    variant: "error",
  })
})

test("a run that ended while the confirmation was open is reported as already finished, not failed", async () => {
  let root = ""
  const h = await fixture({
    sessions: [{ id: "ses-a", title: "Factory run", status: "running" }],
    currentSessionID: "ses-a",
    whileConfirming: () => rm(join(root, ".makina", "factory", "0001-a", "run.lock")),
  })
  root = h.root
  await liveRun(h.root, "0001-a")
  h.commands.get("makina.stop")?.run()
  const toast = await within(h.completion)
  expect(h.dialogs[0]?.message).toContain("0001-a")
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(false)
  expect(toast).toEqual({
    title: "Makina stopped",
    message: "1 session(s) interrupted immediately; already finished: 0001-a",
    variant: "success",
  })
})

test("a plan approval that finished while the confirmation was open is reported as already finished", async () => {
  const previousStateHome = process.env.XDG_STATE_HOME
  const stateHome = await mkdtemp(join(tmpdir(), "makina-tui-stop-state-"))
  dirs.push(stateHome)
  process.env.XDG_STATE_HOME = stateHome
  try {
    let dispose: () => Promise<void> = () => Promise.resolve()
    const h = await fixture({
      sessions: [{ id: "ses-b", title: "Idle chat", status: "idle" }],
      currentSessionID: "ses-b",
      whileConfirming: () => dispose(),
    })
    const root = await repositoryRoot(h.root)
    const control = await startApprovalControl(root, new AbortController().signal)
    dispose = () => control.dispose()
    try {
      const [approval] = await liveApprovals(root)
      if (!approval) throw new Error("approval is not registered")
      h.commands.get("makina.stop")?.run()
      const toast = await within(h.completion)
      expect(h.dialogs[0]?.title).toBe("Stop 1 plan approval(s)?")
      expect(toast).toEqual({
        title: "Makina stopped",
        message: `0 session(s) interrupted immediately; already finished: plan approval ${approval.token}`,
        variant: "success",
      })
    } finally {
      await control.dispose()
    }
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
  }
})

test("an already-finished target counts as neither success nor failure in the stop outcome", () => {
  const finished = { status: "rejected", reason: new Error("no active Makina run") } as const
  expect(
    stopOutcome(
      [
        { label: "0001-a", result: finished, ended: true },
        { label: "0002-b", result: { status: "rejected", reason: new Error("EACCES") } },
      ],
      [],
    ),
  ).toEqual({
    title: "Makina stop failed",
    message:
      "0 session(s) interrupted immediately; already finished: 0001-a; stop marker failed for 0002-b: EACCES",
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
