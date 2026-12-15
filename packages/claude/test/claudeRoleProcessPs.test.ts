import { expect, test } from "bun:test"
import process from "node:process"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { LC_ALL_KEY, TZ_KEY } from "@makina/core/externalKeys.ts"
import { hostPlatform } from "@makina/core/hostPlatform.ts"
import { type ProgramRun, runProgram } from "@makina/core/runProgram.ts"
import { statProcessGroup, statStartTime } from "../src/roleProcessIdentity.ts"
import {
  parsePsRecord,
  procPidInfoStartTime,
  psRunRecord,
  readPsRecord,
  readPsStartTime,
} from "../src/roleProcessPs.ts"
import { DEAD_PID } from "./claudeRoleLifecycleFixtures.ts"

/** The pid and process group of the fixtures. */
const PID = 63_561
const GROUP = 63_560
/** `Wed Dec  2 21:22:03 2026` in UTC, as seconds since the epoch. */
const START_SECONDS = "1796246523"

/** A `ps` reply for {@link PID} with `state` and `command` after the shared columns. */
function psReply(state: string, command: string): string {
  return `${PID} ${GROUP} ${state}   Wed Dec  2 21:22:03 2026     ${command}\n`
}

function exited(stdout: string, code = 0, stderr = ""): ProgramRun {
  return { ended: "exited", code, stdout, stderr }
}

test("a Linux stat record gives the process group and the start time after a command name holding spaces and parentheses", () => {
  const stat = `${PID} (sh (x) y) S 1 ${GROUP} ${GROUP} 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 98765 1000000 200`
  expect(statProcessGroup(stat)).toBe(String(GROUP))
  expect(statStartTime(stat)).toBe("98765")
  expect(statStartTime(`${PID} (sh) S 1 ${GROUP}`)).toBeUndefined()
})

test("a ps row gives the group, the start time in epoch seconds and the whole command line", () => {
  expect(parsePsRecord(psReply("SN", "perl -e sleep 4  two  spaces"), PID)).toEqual({
    processGroup: GROUP,
    zombie: false,
    startTime: START_SECONDS,
    commandLine: "perl -e sleep 4  two  spaces",
  })
  // An argument may hold a newline; the command line keeps it.
  expect(parsePsRecord(psReply("S+", "sh -c echo a\necho b"), PID)?.commandLine).toBe(
    "sh -c echo a\necho b",
  )
})

test("a ps row in the zombie state is a zombie", () => {
  expect(parsePsRecord(psReply("ZN", "<defunct>"), PID)).toEqual({
    processGroup: GROUP,
    zombie: true,
    startTime: START_SECONDS,
    commandLine: "<defunct>",
  })
})

test("a ps row whose arguments ps could not read, shown as the process's name in parentheses, has no command line", () => {
  // What ps answers for a process that replaces its program, and for one that exits.
  expect(parsePsRecord(psReply("S", "(sh)"), PID)).toEqual({
    processGroup: GROUP,
    zombie: false,
    startTime: START_SECONDS,
    commandLine: "",
  })
  expect(parsePsRecord(psReply("?E", "(perl)"), PID)?.commandLine).toBe("")
  expect(psRunRecord(exited(psReply("S", "(Google Chrome He)")), PID)?.commandLine).toBe("")
  // Parentheses around a part of the arguments are the arguments' own.
  expect(parsePsRecord(psReply("S", "sh -c (exit 0)"), PID)?.commandLine).toBe("sh -c (exit 0)")
  expect(parsePsRecord(psReply("S", "(cd /tmp) && true"), PID)?.commandLine).toBe(
    "(cd /tmp) && true",
  )
})

test("a ps row for another pid, or with a start time that names no real time, does not parse", () => {
  expect(parsePsRecord(psReply("S", "sleep 4"), PID + 1)).toBeUndefined()
  expect(parsePsRecord(`${PID} ${GROUP} S Wed Foo  2 21:22:03 2026 sleep\n`, PID)).toBeUndefined()
  expect(parsePsRecord(`${PID} ${GROUP} S Wed Feb 30 21:22:03 2026 sleep\n`, PID)).toBeUndefined()
  expect(parsePsRecord(`${PID} ${GROUP} S Wed Dec  2 25:22:03 2026 sleep\n`, PID)).toBeUndefined()
  expect(parsePsRecord(`${PID} ${GROUP} S 21:22 sleep\n`, PID)).toBeUndefined()
  expect(parsePsRecord("", PID)).toBeUndefined()
})

test("ps's silent exit 1 is a pid that names no process", () => {
  expect(psRunRecord(exited("", 1), PID)).toBeUndefined()
})

test("a pid past the largest macOS gives names no process, without asking ps, which refuses it", async () => {
  expect(await readPsRecord(DEAD_PID)).toBeUndefined()
})

test("any other ps answer it cannot read is a refusal, never a process that is gone", () => {
  const cannotRead = `process ${PID} could not be read with ps`
  expect(() => psRunRecord({ ended: "failed", reason: "/bin/ps gave no answer" }, PID)).toThrow(
    asRefusal(`${cannotRead}: /bin/ps gave no answer`),
  )
  expect(() => psRunRecord(exited("", 1, "ps: bogus: keyword not found\n"), PID)).toThrow(
    asRefusal(`${cannotRead}: exit 1: ps: bogus: keyword not found`),
  )
  expect(() => psRunRecord(exited("garbage\n"), PID)).toThrow(
    asRefusal(`process ${PID} has a ps record that cannot be read`),
  )
  expect(psRunRecord(exited(psReply("S", "sleep 4")), PID)?.startTime).toBe(START_SECONDS)
})

const MILLISECONDS_PER_SECOND = 1000
const UNUSED_PID_PROBE = 99_997
const PS_TIMEOUT_MS = 10_000
const MAX_PS_START_BYTES = 256
const LEADING_PID_PATTERN = /^\d+\s+/u

test("processStartTime matches processIdentity.startTime for self and returns undefined for a dead pid", async () => {
  const { processIdentity, processStartTime } = await import("../src/roleProcessIdentity.ts")
  const [identity, startTime, missing] = await Promise.all([
    processIdentity(process.pid),
    processStartTime(process.pid),
    processStartTime(DEAD_PID),
  ])
  expect(startTime).toBe(identity?.startTime)
  expect(missing).toBeUndefined()
})

if (hostPlatform() === "macos") {
  test("proc_pidinfo start time matches /bin/ps lstart seconds for live processes and skips ps for absent pids", async () => {
    const results = await Promise.all(
      [process.pid, process.ppid].map(async (pid) => {
        const fast = procPidInfoStartTime(pid)
        const ps = await runProgram("/bin/ps", ["-o", "pid=,lstart=", "-p", String(pid)], {
          variables: { [LC_ALL_KEY]: "C", [TZ_KEY]: "UTC" },
          timeoutMs: PS_TIMEOUT_MS,
          maxBytes: MAX_PS_START_BYTES,
        })
        if (ps.ended !== "exited") {
          throw new Error("expected ps to exit cleanly")
        }
        const lstart = ps.stdout.trim().replace(LEADING_PID_PATTERN, "")
        const psSeconds = String(Math.floor(Date.parse(`${lstart} UTC`) / MILLISECONDS_PER_SECOND))
        const readSeconds = await readPsStartTime(pid)
        return { fastStatus: fast.status, readSeconds, psSeconds }
      }),
    )
    for (const item of results) {
      expect(item.fastStatus).toBe("ok")
      expect(item.readSeconds).toBe(item.psSeconds)
    }
    expect(procPidInfoStartTime(UNUSED_PID_PROBE).status).toBe("missing")
    expect(await readPsStartTime(UNUSED_PID_PROBE)).toBeUndefined()
  })
}
