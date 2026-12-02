import { MAKINA_TEST_ISOLATED_KEY, NODE_ENV_KEY } from "./externalKeys.ts"

/** The `NODE_ENV` `bun test` gives every test process it runs. */
const TEST_NODE_ENV = "test"

/**
 * The host process environment, read only through {@link hostEnvironment}. The
 * record is live: reads see later writes, as process.env does. Modules that
 * depend on the environment take it as a defaulted parameter so callers and
 * tests can pass their own record.
 */
export type HostEnvironment = Record<string, string | undefined>

/** The variable the test preload sets once it has fenced a test process's state, network and host programs. */
export const TEST_ISOLATION_KEY = MAKINA_TEST_ISOLATED_KEY

/** The value of {@link TEST_ISOLATION_KEY} in a fenced test process. */
export const TEST_ISOLATION_VALUE = "1"

/**
 * The process environment; Bun's `Bun.env` is the same live record as `process.env`.
 * @throws {Error} In a test process the test preload did not fence (a `bun test` started
 *   outside the repository root skips `bunfig.toml`), so no test reaches the developer's own
 *   state, credentials or network through the host's code.
 */
export function hostEnvironment(): HostEnvironment {
  const environment = Bun.env
  if (
    environment[NODE_ENV_KEY] === TEST_NODE_ENV &&
    environment[TEST_ISOLATION_KEY] !== TEST_ISOLATION_VALUE
  ) {
    throw new Error(
      "refused: this test process is not isolated from the developer's state and network; run bun test from the repository root so bunfig.toml preloads packages/core/test/stateIsolation.ts",
    )
  }
  return environment
}
