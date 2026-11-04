import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"
import { XDG_STATE_HOME_KEY } from "../src/externalKeys.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"

/** The environment variable that points a role or session process at its scratch directory. */
const TMP_VARIABLE = "TMPDIR"

/** Set `name` to `value`, or delete it when `value` is undefined. */
export function assignEnv(name: string, value: string | undefined): void {
  const environment = hostEnvironment()
  if (value === undefined) {
    delete environment[name]
  } else {
    environment[name] = value
  }
}

/**
 * Snapshot the named environment variables and return a function that restores
 * each snapshot value, deleting a variable that was unset; it may run repeatedly,
 * as from an `afterEach` hook of a suite that sets them per test.
 */
export function captureEnv(names: readonly string[]): () => void {
  const previous = names.map((name) => [name, hostEnvironment()[name]] as const)
  return () => {
    for (const [name, value] of previous) {
      assignEnv(name, value)
    }
  }
}

/**
 * Run `run` with each named environment variable set, or deleted when its value
 * is undefined, restoring every original value afterwards even when it throws.
 */
export async function withEnv<T>(
  vars: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const restore = captureEnv(Object.keys(vars))
  try {
    for (const [name, value] of Object.entries(vars)) {
      assignEnv(name, value)
    }
    return await run()
  } finally {
    restore()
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
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const stateHome = await mkdtemp(join(fixtureScratchRoot(), prefix))
  try {
    return await withEnv({ [XDG_STATE_HOME_KEY]: stateHome }, () => run(stateHome))
  } finally {
    await rm(stateHome, { recursive: true, force: true })
  }
}

export { TMP_VARIABLE }
