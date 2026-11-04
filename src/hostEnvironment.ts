/**
 * The host process environment, read only through {@link hostEnvironment}. The
 * record is live: reads see later writes, as process.env does. Modules that
 * depend on the environment take it as a defaulted parameter so callers and
 * tests can pass their own record.
 */
export type HostEnvironment = Record<string, string | undefined>

/** The process environment; Bun's `Bun.env` is the same live record as `process.env`. */
export function hostEnvironment(): HostEnvironment {
  return Bun.env
}
