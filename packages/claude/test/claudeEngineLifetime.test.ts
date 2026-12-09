import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { diagnosticsPath } from "@makina/core/diagnostics.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  type EngineLifetime,
  type LifetimeOptions,
  ORPHAN_LOOK_MS,
  RELAY_GRACE_MS,
  watchLifetime,
} from "../src/engineLifetime.ts"

/** The Claude Code process a fixture server serves. */
const CLAUDE_PID = 4242
/** Pace of the looks in these tests, so a watch is read in milliseconds. */
const LOOK_MS = 2
/** A grace period the fast looks reach within the tests' wait. */
const GRACE_MS = 40
/** What a watch says when its grace period ended it: the period in seconds. */
const NO_RELAY = "no connection from Claude Code for 0.04 seconds"
/** A grace period no test waits out. */
const LONG_GRACE_MS = 60_000
/** Bounded wait for a watch to end, far past its grace period. */
const WAIT = { attempts: 400, intervalMs: 2 }
/** Looks a watch makes before a test reads what it did. */
const SEVERAL_LOOKS = 5

/** Every watch a test started, stopped after it so a failed assertion leaves no look running. */
const lifetimes: EngineLifetime[] = []

afterEach(() => {
  for (const lifetime of lifetimes.splice(0)) {
    lifetime.stop()
  }
})

/** Starts a watch and keeps it for the stop after the test. */
function startedWatch(options: LifetimeOptions): EngineLifetime {
  const lifetime = watchLifetime(options)
  lifetimes.push(lifetime)
  return lifetime
}

/** A watch of a listening server over a process whose life the test sets, with each end and each look recorded. */
function watched(graceMs: number, isLive: () => boolean = () => true) {
  const ends: string[] = []
  const looks: number[] = []
  const lifetime = startedWatch({
    claudePid: CLAUDE_PID,
    isLive: (pid) => {
      looks.push(pid)
      return isLive()
    },
    end: (reason) => ends.push(reason),
    lookMs: LOOK_MS,
    graceMs,
  })
  lifetime.listening()
  return { ends, looks, lifetime }
}

test("the shipped pace looks often within the grace period, so a Claude Code process that ended is noticed long before it", () => {
  expect(ORPHAN_LOOK_MS).toBeLessThan(RELAY_GRACE_MS)
})

test("a server whose Claude Code process is gone ends at once, once, and looks no more", async () => {
  const claude = { live: true }
  const { ends, looks, lifetime } = watched(LONG_GRACE_MS, () => claude.live)
  expect(await pollUntil(() => looks.length >= SEVERAL_LOOKS, WAIT)).toBe(true)
  expect(ends).toEqual([])
  claude.live = false
  expect(await pollUntil(() => ends.length > 0, WAIT)).toBe(true)
  const lookedUntilEnd = looks.length
  expect(
    await pollUntil(() => looks.length > lookedUntilEnd, { attempts: 20, intervalMs: 2 }),
  ).toBe(false)
  expect(ends).toEqual(["its Claude Code process ended"])
  expect(looks.every((pid) => pid === CLAUDE_PID)).toBe(true)
  lifetime.stop()
})

test("a server no relay returns to ends after the grace period, though its Claude Code process lives", async () => {
  const { ends, lifetime } = watched(GRACE_MS)
  expect(await pollUntil(() => ends.length > 0, WAIT)).toBe(true)
  expect(ends).toEqual([NO_RELAY])
  lifetime.stop()
})

test("a server that does not listen yet never ends by the grace period, and still ends at once when its Claude Code process is gone", async () => {
  const claude = { live: true }
  const ends: string[] = []
  const looks: number[] = []
  const lifetime = startedWatch({
    claudePid: CLAUDE_PID,
    isLive: (pid) => {
      looks.push(pid)
      return claude.live
    },
    end: (reason) => ends.push(reason),
    lookMs: LOOK_MS,
    graceMs: GRACE_MS,
  })
  const since = Date.now()
  expect(await pollUntil(() => Date.now() - since > GRACE_MS + GRACE_MS, WAIT)).toBe(true)
  expect({ ends, looked: looks.length >= SEVERAL_LOOKS }).toEqual({ ends: [], looked: true })
  claude.live = false
  expect(await pollUntil(() => ends.length > 0, WAIT)).toBe(true)
  expect(ends).toEqual(["its Claude Code process ended"])
  lifetime.stop()
})

test("a connected relay stops every look, and the grace period starts over when the last relay leaves", async () => {
  const { ends, looks, lifetime } = watched(GRACE_MS)
  lifetime.relays(1)
  const lookedWhileConnected = looks.length
  await Bun.sleep(GRACE_MS + GRACE_MS)
  expect(looks).toHaveLength(lookedWhileConnected)
  expect(ends).toEqual([])
  const left = Date.now()
  lifetime.relays(0)
  expect(await pollUntil(() => ends.length > 0, WAIT)).toBe(true)
  expect(Date.now() - left).toBeGreaterThanOrEqual(GRACE_MS - LOOK_MS)
  lifetime.relays(1)
  lifetime.relays(0)
  expect(ends).toHaveLength(1)
})

test("a stopped watch never ends the server, whatever its relays do afterwards", async () => {
  const { ends, looks, lifetime } = watched(GRACE_MS, () => false)
  lifetime.stop()
  lifetime.relays(0)
  await Bun.sleep(GRACE_MS + GRACE_MS)
  expect(ends).toEqual([])
  expect(looks).toEqual([])
})

test("a look that cannot be made is recorded once and keeps the server until the grace period ends it", async () => {
  await withStateHome("el-", async () => {
    const ends: string[] = []
    const lifetime = startedWatch({
      claudePid: CLAUDE_PID,
      isLive: () => {
        throw new Error("the process table is unreadable")
      },
      end: (reason) => ends.push(reason),
      lookMs: LOOK_MS,
      graceMs: GRACE_MS,
    })
    lifetime.listening()
    expect(await pollUntil(() => ends.length > 0, WAIT)).toBe(true)
    lifetime.stop()
    expect(ends).toEqual([NO_RELAY])
    const recorded = (await readFile(diagnosticsPath(), "utf8"))
      .split("\n")
      .filter((line) => line.includes("could not look at Claude Code process"))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toContain(
      `the engine server could not look at Claude Code process ${CLAUDE_PID}: the process table is unreadable`,
    )
  })
})
