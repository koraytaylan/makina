import { describe, expect, test } from "bun:test"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { registerPlanAuthorTab } from "../src/tuiAuthor.ts"

describe("plan author session tabs", () => {
  test("focuses a new tab only for a Makina author session in the current location", () => {
    let onCreated: ((event: unknown) => void) | undefined
    const focused: string[] = []
    let unsubscribed = false
    const context = {
      location: { directory: "/repo" },
      data: {
        on: (_type: string, handler: (event: unknown) => void) => {
          onCreated = handler
          return () => {
            unsubscribed = true
          }
        },
        location: { default: () => ({ directory: "/repo" }) },
      },
      ui: {
        tabs: {
          focus: (sessionID: string) => {
            focused.push(sessionID)
            return true
          },
        },
        toast: { show: () => Promise.resolve() },
      },
    } as unknown as TuiContext

    const stop = registerPlanAuthorTab(context)
    const emit = (sessionID: string, title: string, directory = "/repo") =>
      onCreated?.({ data: { sessionID, title, location: { directory } } })

    emit("unrelated", "Review something")
    emit("other-location", "[makina] author plan 0012", "/other")
    emit("author-1", "[makina] author plan 0011 — add plugin support")

    expect(focused).toEqual(["author-1"])
    stop()
    expect(unsubscribed).toBe(true)
  })

  test("does not try to open a session tab when tabs are disabled", () => {
    const messages: string[] = []
    let onCreated: ((event: unknown) => void) | undefined
    const context = {
      location: { directory: "/repo" },
      data: {
        on: (_type: string, handler: (event: unknown) => void) => {
          onCreated = handler
          return () => {}
        },
        location: { default: () => ({ directory: "/repo" }) },
      },
      ui: {
        tabs: { focus: () => false },
        toast: { show: (input: { message: string }) => { messages.push(input.message); return Promise.resolve() } },
      },
    } as unknown as TuiContext

    registerPlanAuthorTab(context)
    onCreated?.({ data: { sessionID: "author-1", title: "[makina] author plan 0011", location: { directory: "/repo" } } })

    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain("session tabs are disabled")
  })
})
