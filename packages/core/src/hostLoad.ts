/**
 * A sampled view of the machine's load and memory pressure, and the rule that
 * turns such a view into a bound on parallel work.
 *
 * The sample reads the operating system's own counters, so the rule stays the
 * same on every host: a machine short of memory or busy beyond its processor
 * count gets fewer parallel workers, and an idle machine gets them back. Linux
 * gives them in `/proc`; macOS gives them through `sysctl`, whose memory level
 * counts the memory the kernel can reclaim as available, where the free-memory
 * counter of Node.js counts only the pages no one uses and reads as a machine
 * always short of memory.
 */
import { readFileSync } from "node:fs"
import { availableParallelism, freemem, loadavg, totalmem } from "node:os"
import { LC_ALL_KEY } from "./externalKeys.ts"
import { hostPlatform } from "./hostPlatform.ts"
import type { ProgramRun } from "./runProgram.ts"
import { runProgramSync } from "./runProgramSync.ts"

/** A view of the machine's load and memory pressure at one moment. */
interface HostLoad {
  /** The one-minute load average. */
  load1: number
  /** The five-minute load average. */
  load5: number
  /** The number of processors the load is measured against. */
  cpuCount: number
  /** The share of the memory that is available, from 0 to 1. */
  memoryAvailable: number
  /** The share of the swap space in use, from 0 to 1. */
  swapUsed: number
}

/** The bounds a scaled concurrency stays within. */
interface ConcurrencyBounds {
  /** The least number of workers that may run at once. */
  min: number
  /** The most number of workers that may run at once. */
  max: number
}

/** Below this share of available memory the machine is short of memory. */
const MEMORY_FLOOR = 0.1
/** Occupied swap can outlast pressure. Require low headroom too, with a margin before scaling up. */
const SWAP_CEILING = 0.8
const SWAP_MEMORY_FLOOR = 0.2
const SWAP_MEMORY_RECOVERY = 0.25
/** Above this load per processor the machine is busy. */
const BUSY_LOAD = 1.5
/** Below this load per processor the machine is idle and can take more work. */
const IDLE_LOAD = 0.75
/** How many workers an idle machine gains at a time. */
const SCALE_STEP = 2
/** The whitespace between the fields of a `/proc/loadavg` line. */
const WHITESPACE = /\s+/u
/** The key and the value of one `/proc/meminfo` line. */
const MEMINFO_LINE = /^(?<key>[A-Za-z_()]+):\s+(?<value>\d+)/u

const SYSCTL_PROGRAM = "/usr/sbin/sysctl"
/** The share of memory the kernel counts as available, in percent, then the swap usage line. */
const MAC_MEMORY_KEYS = ["kern.memorystatus_level", "vm.swapusage"]
const SYSCTL_TIMEOUT_MS = 2000
const MAX_SYSCTL_BYTES = 4096
const PERCENT = 100
const ALL_DIGITS = /^\d+$/u
/** The total and used swap of a `vm.swapusage` line, which `sysctl` gives in megabytes. */
const SWAP_USAGE = /total = (?<total>\d+(?:\.\d+)?)M\s+used = (?<used>\d+(?:\.\d+)?)M/u

/** The load averages of one `/proc/loadavg` line. */
function parseLoadavg(text: string): { load1: number; load5: number } | undefined {
  const fields = text.trim().split(WHITESPACE)
  const load1 = Number(fields[0])
  const load5 = Number(fields[1])
  if (!(Number.isFinite(load1) && Number.isFinite(load5))) {
    return undefined
  }
  return { load1, load5 }
}

/** The kilobyte values of one `/proc/meminfo` text, by their key. */
function meminfoValues(text: string): Map<string, number> {
  const values = new Map<string, number>()
  for (const line of text.split("\n")) {
    const fields = MEMINFO_LINE.exec(line)?.groups
    if (fields?.key !== undefined && fields.value !== undefined) {
      values.set(fields.key, Number(fields.value))
    }
  }
  return values
}

/** The memory and swap shares of one `/proc/meminfo` text. */
function parseMeminfo(text: string): { available: number; swapUsed: number } | undefined {
  const values = meminfoValues(text)
  const total = values.get("MemTotal")
  const available = values.get("MemAvailable")
  if (total === undefined || available === undefined || total <= 0) {
    return undefined
  }
  const swapTotal = values.get("SwapTotal") ?? 0
  const swapFree = values.get("SwapFree") ?? 0
  return {
    available: share(available, total),
    swapUsed: share(swapTotal - swapFree, swapTotal),
  }
}

/**
 * The memory and swap shares of a `sysctl -n kern.memorystatus_level vm.swapusage`
 * text, or undefined when either line does not read as one.
 */
function parseMacMemory(text: string): { available: number; swapUsed: number } | undefined {
  const [level = "", usage = ""] = text.split("\n")
  const swap = SWAP_USAGE.exec(usage)?.groups
  if (!ALL_DIGITS.test(level) || Number(level) > PERCENT || swap === undefined) {
    return undefined
  }
  return {
    available: share(Number(level), PERCENT),
    swapUsed: share(Number(swap.used), Number(swap.total)),
  }
}

/** The memory and swap shares a `sysctl` run reads as; a failed run reads as none. */
function macMemoryOf(run: ProgramRun): { available: number; swapUsed: number } | undefined {
  if (run.ended === "failed" || run.code !== 0) {
    return undefined
  }
  return parseMacMemory(run.stdout)
}

/** One part of a whole, as a share from 0 to 1. */
function share(part: number, whole: number): number {
  if (whole <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, part / whole))
}

/** The contents of a readable file, or undefined when it cannot be read. */
function readFileIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** The share of the memory that is free, from the portable counters. */
function freeMemoryShare(): number {
  const total = totalmem()
  if (total <= 0) {
    return 1
  }
  return share(freemem(), total)
}

/** The portable load averages of a host without the operating system's counters. */
function portableLoad(cpuCount: number): HostLoad {
  const averages = loadavg()
  return {
    load1: averages[0],
    load5: averages[1],
    cpuCount,
    memoryAvailable: freeMemoryShare(),
    swapUsed: 0,
  }
}

/**
 * The load of a macOS machine, or undefined when `sysctl` gives no memory
 * level it can read: a guess from the free-memory counter would always read as
 * a machine short of memory.
 */
function macHostLoad(cpuCount: number): HostLoad | undefined {
  const run = runProgramSync(SYSCTL_PROGRAM, ["-n", ...MAC_MEMORY_KEYS], {
    variables: { [LC_ALL_KEY]: "C" },
    timeoutMs: SYSCTL_TIMEOUT_MS,
    maxBytes: MAX_SYSCTL_BYTES,
  })
  const memory = macMemoryOf(run)
  if (memory === undefined) {
    return undefined
  }
  const [load1 = 0, load5 = 0] = loadavg()
  return { load1, load5, cpuCount, memoryAvailable: memory.available, swapUsed: memory.swapUsed }
}

/**
 * The load of this machine, or undefined when it cannot be read at all. The
 * operating system's counters are read where they exist, on macOS through
 * `sysctl`; any other host without them falls back to the portable load average
 * and free-memory share, which knows nothing of swap and so reports no swap
 * pressure.
 */
function readHostLoad(): HostLoad | undefined {
  const cpuCount = Math.max(1, availableParallelism())
  if (hostPlatform() === "macos") {
    return macHostLoad(cpuCount)
  }
  const loadavgText = readFileIfPresent("/proc/loadavg")
  const meminfoText = readFileIfPresent("/proc/meminfo")
  let load: { load1: number; load5: number } | undefined
  if (loadavgText !== undefined) {
    load = parseLoadavg(loadavgText)
  }
  let memory: { available: number; swapUsed: number } | undefined
  if (meminfoText !== undefined) {
    memory = parseMeminfo(meminfoText)
  }
  if (load === undefined && memory === undefined) {
    return portableLoad(cpuCount)
  }
  const portable = portableLoad(cpuCount)
  const averages = load ?? { load1: portable.load1, load5: portable.load5 }
  return {
    load1: averages.load1,
    load5: averages.load5,
    cpuCount,
    memoryAvailable: memory?.available ?? freeMemoryShare(),
    swapUsed: memory?.swapUsed ?? 0,
  }
}

/** The pressure responsible for a reduced task limit, when present. */
function loadPressure(load: HostLoad): string | undefined {
  if (load.memoryAvailable < MEMORY_FLOOR) {
    return "low memory"
  }
  if (load.swapUsed >= SWAP_CEILING && load.memoryAvailable < SWAP_MEMORY_FLOOR) {
    return "high swap use"
  }
  if (load.load1 / load.cpuCount > BUSY_LOAD) {
    return "high CPU load"
  }
}

function waitingForMemory(load: HostLoad): boolean {
  return load.swapUsed >= SWAP_CEILING && load.memoryAvailable < SWAP_MEMORY_RECOVERY
}

function loadSummary(load: HostLoad): string {
  const memory = Math.round(load.memoryAvailable * PERCENT)
  const swap = Math.round(load.swapUsed * PERCENT)
  return `${memory}% memory available, ${swap}% swap used, load ${load.load1} on ${load.cpuCount} processors`
}

/**
 * The bound on parallel work a machine under `load` deserves.
 *
 * Low memory or high CPU load halves the bound. An idle machine gains workers
 * once memory recovers. Both changes respect the configured limits.
 */
function decideConcurrency(target: number, load: HostLoad, bounds: ConcurrencyBounds): number {
  const floor = Math.max(1, Math.min(bounds.min, bounds.max))
  const ceiling = Math.max(floor, bounds.max)
  const current = Math.min(ceiling, Math.max(floor, target))
  if (loadPressure(load)) {
    return Math.max(floor, Math.floor(current / 2))
  }
  if (!waitingForMemory(load) && Math.max(load.load1, load.load5) / load.cpuCount < IDLE_LOAD) {
    return Math.min(ceiling, current + SCALE_STEP)
  }
  return current
}

export type { ConcurrencyBounds, HostLoad }
export {
  decideConcurrency,
  loadPressure,
  loadSummary,
  macMemoryOf,
  parseMeminfo,
  readHostLoad,
  SWAP_MEMORY_FLOOR,
  SWAP_MEMORY_RECOVERY,
  waitingForMemory,
}
