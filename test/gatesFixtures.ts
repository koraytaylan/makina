import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { initTestRepository, scratchInto } from "./execution.ts"

export const SHORT_GATE_TIMEOUT_MS = 30

export const ABORT_AFTER_MS = 100

export const RED = "\u001b[31m"

export const RESET = "\u001b[0m"

export const gatesDirectories: string[] = []
export const scratchDirectory = scratchInto(gatesDirectories, "makina-gates-")

/** A Git checkout whose `out/` directory is ignored preparation output. */
export async function checkout(): Promise<string> {
  const root = await scratchDirectory()
  await initTestRepository(root)
  await writeFile(join(root, ".gitignore"), "out/\n")
  await writeFile(join(root, "input"), "original\n")
  await gitOk(root, ["add", ".gitignore"])
  await gitOk(root, ["commit", "-q", "-m", "test: ignore preparation output"])
  return root
}

/** Abort the returned signal shortly after a gate command has started. */
export function abortSoon(): { signal: AbortSignal; reason: Error } {
  const controller = new AbortController()
  const reason = new Error("user stop")
  setTimeout(() => controller.abort(reason), ABORT_AFTER_MS)
  return { signal: controller.signal, reason }
}

export const IDENTITY = "git -c user.name=test -c user.email=test@example.invalid"

export const HUGE_LINE_BYTES = 1_048_576

export const EURO = "\u20AC"

export const EURO_BYTES = 3

/** Enough three-byte scalars to exceed the evidence byte bound at a non-scalar offset. */
export const EURO_REPEATS = 30_000

export const EURO_RUN = /^\u20AC+$/u

export const RETAINED_LINES = 40

export const TOTAL_LINES = 100

export const MAX_EVIDENCE_BYTES = 65_536

/** Room for the gate header and the omitted-bytes marker around the bounded detail. */
export const EVIDENCE_OVERHEAD_BYTES = 256
