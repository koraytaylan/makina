import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, realpath } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import process from "node:process"
import type { GateResult } from "./gates.ts"
import type { Gate } from "./types.ts"

interface VerificationPolicy {
  directory: string
  gates: Gate[]
  allowShell: boolean
}

interface VerificationRegistry {
  sessions: Map<string, VerificationPolicy>
  cache: Map<string, GateResult>
  pending: Map<string, Promise<GateResult>>
}

const REGISTRY_KEY = Symbol.for("opencode-makina.verification")
const MAX_CACHED_PROOFS = 256

function registry(): VerificationRegistry {
  const host = globalThis as typeof globalThis & Record<symbol, VerificationRegistry | undefined>
  const value = host[REGISTRY_KEY] ?? { sessions: new Map(), cache: new Map(), pending: new Map() }
  host[REGISTRY_KEY] = value
  return value
}

/** Bind role checks to host-selected commands, with an explicit host-authorized architect exemption. */
export function bindVerification(
  sessionId: string,
  directory: string,
  gates: Gate[],
  allowShell = false,
): void {
  registry().sessions.set(sessionId, {
    directory,
    allowShell,
    gates: gates
      .filter((gate) => allowShell || gate.scope === "task")
      .map((gate) => ({
        ...gate,
        ...(gate.inputs ? { inputs: [...gate.inputs] } : {}),
      })),
  })
}

/** Remove authority only after the child has stopped. */
export function clearVerification(sessionId: string): void {
  registry().sessions.delete(sessionId)
}

/** Whether a session has host-bound verification authority. */
export function verificationBound(sessionId: string): boolean {
  return registry().sessions.has(sessionId)
}

/** Architects are exempt from the worker shell restriction, not from their role's other permissions. */
export function verificationShellRestricted(sessionId: string): boolean {
  const policy = registry().sessions.get(sessionId)
  return policy !== undefined && !policy.allowShell
}

/** Permit architect diagnostics while retaining specific Git denials and read-only/plan-record rules. */
export function architectVerificationRules(
  rules: Array<{ action: string; resource: string; effect: string }>,
): Array<{ action: string; resource: string; effect: string }> {
  return [
    ...rules.filter((rule) => rule.action !== "shell"),
    { action: "shell", resource: "*", effect: "allow" },
    ...rules
      .filter((rule) => rule.action === "shell" && rule.resource !== "*")
      .flatMap((rule) => {
        if (rule.effect === "deny" && rule.resource === "git merge*")
          return [rule, { action: "shell", resource: "git merge-base *", effect: "allow" }]
        return [rule]
      }),
  ]
}

/** Workers resolve task gates only; architects may resolve any configured gate. */
export function roleVerification(sessionId: string, name?: string): VerificationPolicy {
  const policy = registry().sessions.get(sessionId)
  if (!policy) throw new Error("verification is available only to active factory roles")
  if (name === undefined) return policy
  const gate = policy.gates.find((candidate) => candidate.name === name)
  if (!gate) throw new Error(`gate '${name}' is not an approved check for this role`)
  return { ...policy, gates: [gate] }
}

/** Reuse successful proofs only for a declared complete input closure, never failed or interrupted runs. */
export async function verifiedGate(
  gate: Gate,
  directory: string,
  execute: () => Promise<GateResult>,
  signal?: AbortSignal,
): Promise<GateResult> {
  signal?.throwIfAborted()
  if (!gate.inputs) return execute()
  const key = await inputKey(gate, directory, signal)
  signal?.throwIfAborted()
  const state = registry()
  const cached = state.cache.get(key)
  if (cached)
    return {
      ...cached,
      reused: true,
      output: `${cached.output}\nReused host proof for identical declared inputs.`,
    }
  // Callers wait for existing work, but never cancel another caller's proof.
  const pending = state.pending.get(key)
  if (pending) {
    const result = await waitForProof(pending, signal)
    signal?.throwIfAborted()
    if (!result.passed) return result
    return verifiedGate(gate, directory, execute, signal)
  }
  const running = executeVerified(gate, directory, execute, { key, signal })
  state.pending.set(key, running)
  try {
    return await running
  } finally {
    state.pending.delete(key)
  }
}

async function executeVerified(
  gate: Gate,
  directory: string,
  execute: () => Promise<GateResult>,
  options: { key: string; signal?: AbortSignal },
): Promise<GateResult> {
  const { key, signal } = options
  const result = await execute()
  signal?.throwIfAborted()
  if ((await inputKey(gate, directory, signal)) !== key) {
    const output = `${result.output}\nDeclared verification inputs changed during execution; this proof cannot accept the checkout.`
    return {
      ...result,
      passed: false,
      output,
      fingerprint: createHash("sha256").update(output).digest("hex"),
    }
  }
  if (result.passed) storeProof(key, result)
  return result
}

function storeProof(key: string, result: GateResult): void {
  const { cache } = registry()
  if (cache.size >= MAX_CACHED_PROOFS) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  cache.set(key, result)
}

async function waitForProof(
  pending: Promise<GateResult>,
  signal?: AbortSignal,
): Promise<GateResult> {
  if (!signal) {
    return pending
  }
  signal.throwIfAborted()
  let cancel: () => void = () => undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

async function inputKey(gate: Gate, directory: string, signal?: AbortSignal): Promise<string> {
  const paths = await inputPaths(gate.inputs ?? [], directory, signal)
  const canonical = await realpath(directory)
  const environment = Object.entries(process.env).sort(([left], [right]) =>
    left.localeCompare(right),
  )
  const hash = createHash("sha256").update(JSON.stringify({ directory, gate, environment }))
  await [...paths].sort().reduce(async (previous, path) => {
    await previous
    signal?.throwIfAborted()
    const absolute = resolve(directory, path)
    if (absolute !== resolve(directory) && !absolute.startsWith(`${resolve(directory)}${sep}`)) {
      throw new Error(`verification input '${path}' is outside the checkout`)
    }
    const info = await lstat(absolute)
    hash.update(JSON.stringify([path, info.mode]))
    if (info.isSymbolicLink()) {
      // Symlink targets may be outside the declared closure; refuse unsafe reuse.
      throw new Error(
        `verification input '${path}' is a symlink; declare regular-file inputs instead`,
      )
    }
    if ((await realpath(absolute)) !== join(canonical, path)) {
      throw new Error(
        `verification input '${path}' traverses a symlink; declare regular-file inputs instead`,
      )
    }
    if (!(info.isFile() || info.isDirectory()))
      throw new Error(`verification input '${path}' is not a regular file or directory`)
    if (info.isFile()) {
      const contents = await fileHash(absolute, signal)
      hash.update(contents)
    }
  }, Promise.resolve())
  signal?.throwIfAborted()
  return hash.digest("hex")
}

async function inputPaths(
  patterns: string[],
  directory: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const paths = new Set<string>()
  await patterns.reduce(async (previous, pattern) => {
    await previous
    signal?.throwIfAborted()
    for await (const path of new Bun.Glob(pattern).scan({
      cwd: directory,
      dot: true,
      onlyFiles: false,
    })) {
      signal?.throwIfAborted()
      paths.add(path)
    }
  }, Promise.resolve())
  return paths
}

async function fileHash(path: string, signal?: AbortSignal): Promise<Buffer> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest()
}
