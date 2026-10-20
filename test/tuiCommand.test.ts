import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import type { ToastOptions } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { gitOk } from "../src/git.ts"
import { invokingLocation, makinaCommand, tuiRepositoryRoot } from "../src/tuiCommand.ts"

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function scratch(): Promise<string> {
  const cache = process.env.TMPDIR ?? join(homedir(), ".cache")
  await mkdir(cache, { recursive: true })
  const dir = await realpath(await mkdtemp(join(cache, "makina-tui-command-")))
  dirs.push(dir)
  return dir
}

function toastContext(): { context: TuiContext; toasts: Promise<ToastOptions> } {
  const shown = Promise.withResolvers<ToastOptions>()
  const context = {
    ui: {
      toast: {
        show: (toast: ToastOptions) => {
          shown.resolve(toast)
          return Promise.resolve()
        },
      },
    },
  } as unknown as TuiContext
  return { context, toasts: shown.promise }
}

test("a Makina command is a grouped palette and slash entry that reports failures as error toasts", async () => {
  const { context, toasts } = toastContext()
  const command = makinaCommand(context, {
    id: "makina.example",
    title: "Makina example",
    slash: "makina-example",
    failureTitle: "Makina example failed",
    run: () => Promise.reject(new Error("boom")),
  })
  expect(command).toMatchObject({
    id: "makina.example",
    title: "Makina example",
    group: "Makina",
    palette: true,
    slash: { name: "makina-example" },
  })
  expect(command.run()).toBeUndefined()
  expect(await toasts).toEqual({
    title: "Makina example failed",
    message: "boom",
    variant: "error",
  })
})

test("a Makina command passes its context to the body", async () => {
  const { context } = toastContext()
  const received = Promise.withResolvers<TuiContext>()
  makinaCommand(context, {
    id: "makina.example",
    title: "Makina example",
    slash: "makina-example",
    failureTitle: "unused",
    run: (current) => {
      received.resolve(current)
      return Promise.resolve()
    },
  }).run()
  expect(await received.promise).toBe(context)
})

test("the invoking location prefers the attached location over the host default", () => {
  const defaultLocation = { directory: "/default" }
  const attached = { directory: "/attached" }
  const data = { location: { default: () => defaultLocation } }
  expect(invokingLocation({ location: attached, data } as unknown as TuiContext)).toBe(attached)
  expect(invokingLocation({ data } as unknown as TuiContext)).toBe(defaultLocation)
})

test("the repository root is found from a nested directory and is undefined outside Git", async () => {
  const outside = await scratch()
  expect(await tuiRepositoryRoot(outside)).toBeUndefined()
  const repository = await scratch()
  await gitOk(repository, ["init", "-q", "-b", "main"])
  const nested = join(repository, "a", "b")
  await mkdir(nested, { recursive: true })
  expect(await tuiRepositoryRoot(nested)).toBe(repository)
})
