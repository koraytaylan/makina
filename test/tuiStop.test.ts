import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  DialogConfirmOptions,
  KeymapCommand,
  ToastOptions,
} from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { stopRequestPath } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { registerStopCommand } from "../src/tuiStop.ts"

const dirs: string[] = []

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
  currentSessionID?: string
  families?: Record<string, string[]>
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
  const context = {
    location: { directory: root },
    data: {
      location: { default: () => ({ directory: root }) },
      session: {
        list: () =>
          options.sessions.map((session) => ({
            id: session.id,
            title: session.title,
            location: { directory: root },
          })),
        status: (sessionId: string) =>
          options.sessions.find((session) => session.id === sessionId)?.status ?? "idle",
        family: (sessionId: string) => options.families?.[sessionId] ?? [sessionId],
      },
    },
    client: {
      session: {
        interrupt: (input: { sessionID: string }) => {
          interrupts.push(input.sessionID)
          return Promise.resolve({})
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
        confirm: (input: DialogConfirmOptions) => {
          dialogs.push(input)
          return Promise.resolve(options.confirm ?? true)
        },
      },
      toast: {
        show: (input: ToastOptions) => {
          completion.resolve(input)
          return Promise.resolve({})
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

function within<T>(promise: Promise<T>, timeoutMs = 5_000): Promise<T> {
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
  expect(toast.title).toBe("Sessions stopped")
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
  expect(h.dialogs[0]?.message).toContain("Makina stop markers will be written for: 0001-a")
  expect(await Bun.file(stopRequestPath(h.root, "0001-a")).exists()).toBe(true)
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
