import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"

/**
 * Run `run` with each named environment variable set, or deleted when its value
 * is undefined, restoring every original value afterwards even when it throws.
 */
export async function withEnv<T>(
  vars: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = Object.entries(vars).map(([name]) => [name, process.env[name]] as const)
  const assign = (name: string, value: string | undefined): void => {
    if (value === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = value
    }
  }
  try {
    for (const [name, value] of Object.entries(vars)) {
      assign(name, value)
    }
    return await run()
  } finally {
    for (const [name, value] of previous) {
      assign(name, value)
    }
  }
}

/**
 * Run `run` against a fresh private `XDG_STATE_HOME`, restoring the previous
 * value and removing the directory afterwards even when it throws.
 */
export async function withStateHome<T>(
  prefix: string,
  run: (stateHome: string) => Promise<T>,
): Promise<T> {
  const stateHome = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await withEnv({ XDG_STATE_HOME: stateHome }, () => run(stateHome))
  } finally {
    await rm(stateHome, { recursive: true, force: true })
  }
}
