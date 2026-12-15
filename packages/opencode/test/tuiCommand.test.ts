import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { required } from "@makina/core/test/required.ts"
import { within } from "@makina/core/test/timing.ts"
import type { KeymapCommand, ToastOptions } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import {
  invokingLocation,
  makinaCommand,
  READABLE_TOAST_DURATION_MS,
  registerMakinaCommands,
  requireRepositoryRoot,
} from "../src/tuiCommand.ts"

const scratch = scratchDirectories("makina-require-root-")

function toastContext(): { context: TuiContext; toasts: Promise<ToastOptions> } {
  const shown = Promise.withResolvers<ToastOptions>()
  const context = {
    ui: {
      toast: {
        show: (toast: ToastOptions) => {
          shown.resolve(toast)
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
  expect(await within(received.promise, "the command's run")).toBe(context)
})

test("Makina commands register as one global layer of grouped commands that toast failures", async () => {
  const { context, toasts } = toastContext()
  const layers: (() => { mode?: string; commands: KeymapCommand[] })[] = []
  const keyed = {
    ...context,
    keymap: { layer: (registered: (typeof layers)[number]) => layers.push(registered) },
  } as unknown as TuiContext
  registerMakinaCommands(keyed, [
    {
      id: "makina.one",
      title: "One",
      slash: "makina-one",
      failureTitle: "unused",
      run: () => Promise.resolve(),
    },
    {
      id: "makina.two",
      title: "Two",
      slash: "makina-two",
      failureTitle: "Two failed",
      run: () => Promise.reject(new Error("bust")),
    },
  ])
  expect(layers).toHaveLength(1)
  const layer = required(layers[0], "layers 0")()
  expect(layer.mode).toBe("global")
  expect(layer.commands.map((command) => [command.id, command.slash, command.group])).toEqual([
    ["makina.one", { name: "makina-one" }, "Makina"],
    ["makina.two", { name: "makina-two" }, "Makina"],
  ])
  required(layer.commands[1], "layer commands 1").run()
  expect(await toasts).toEqual({ title: "Two failed", message: "bust", variant: "error" })
})

test("the invoking location prefers the attached location over the host default", () => {
  const defaultLocation = { directory: "/default" }
  const attached = { directory: "/attached" }
  const data = { location: { default: () => defaultLocation } }
  expect(invokingLocation({ location: attached, data } as unknown as TuiContext)).toBe(attached)
  expect(invokingLocation({ data } as unknown as TuiContext)).toBe(defaultLocation)
})

test("the repository requirement resolves a checkout root and refuses anything else once", async () => {
  const directory = await scratch()
  const shown: ToastOptions[] = []
  const context = {
    location: { directory },
    ui: { toast: { show: (toast: ToastOptions) => shown.push(toast) } },
  } as unknown as TuiContext
  expect(await requireRepositoryRoot(context, "Example refused")).toBeUndefined()
  expect(shown).toEqual([
    {
      title: "Example refused",
      message: `${directory} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    },
  ])
  await gitOk(directory, ["init", "-q", "-b", "main"])
  const root = await requireRepositoryRoot(context, "Example refused")
  expect(root).toBe((await gitOk(directory, ["rev-parse", "--show-toplevel"])).trim())
  expect(shown).toHaveLength(1)
})

test("invokingLocation targets the active session directory in multi-repo workspaces", () => {
  const startup = { directory: "/startup-repo" }
  const active = { directory: "/second-repo" }
  const fallback = { directory: "/default-repo" }
  const getSession = (id: string) => {
    if (id === "s-other") {
      return { location: active }
    }
  }
  const context = {
    location: startup,
    ui: { router: { current: () => ({ type: "session", [SESSION_ID_FIELD]: "s-other" }) } },
    data: {
      session: { get: getSession },
      location: { default: () => fallback },
    },
  } as unknown as TuiContext
  expect(invokingLocation(context)).toBe(active)

  const homeContext = {
    location: startup,
    ui: { router: { current: () => ({ type: "home" }) } },
    data: {
      session: { get: () => ({ location: active }) },
      location: { default: () => fallback },
    },
  } as unknown as TuiContext
  expect(invokingLocation(homeContext)).toBe(startup)
})
