import { copyFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { SNAPSHOT_DIFF } from "./checkoutSnapshot.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import { lstatIfPresent } from "./fsPath.ts"
import type { GateRunOptions } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { git, LITERAL_PATHSPECS } from "./git.ts"
import { planRecordsDirty } from "./integrationEdits.ts"
import { capitalized, type IsolatedCheckoutOptions, isolatedCheckout } from "./lifecycle.ts"
import { foldSequentially, forEachSequentially, mapSequentially } from "./sequential.ts"
import {
  realOrListedPath,
  type SharedGitState,
  sharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "./sharedGitState.ts"
import { type SnapshotEntry, snapshotEntry } from "./snapshotEntries.ts"
import type { ExecutionCheck, Gate } from "./types.ts"

/** Default failure prefix of {@link prove}. */
const LIFECYCLE_PROOF_FAILURE = "Execution lifecycle proof failed"

/** Options of {@link prove}. */
interface ProveOptions {
  signal?: AbortSignal
  /** Fail a gate that changes project files or Git state; set only for real proof gates. */
  rejectCheckoutChanges?: boolean
  /** Prefix naming the failed sweep; defaults to {@link LIFECYCLE_PROOF_FAILURE}. */
  failure?: string
  /** Told each gate as it starts, so a caller can report readiness progress. */
  onProgress?: GateRunOptions["onProgress"]
}

/**
 * Run `gates` freshly in `directory` and return their evidence, failing on the
 * first red gate with its output. `rejectCheckoutChanges` is set only for sweeps
 * that replay real proof gates; architect actions and witness commands may write
 * files. This is the single place lifecycle and feasibility sweeps bypass the
 * proof cache.
 */
async function prove(
  gates: Gate[],
  directory: string,
  log: (message: string) => void,
  options: ProveOptions = {},
): Promise<string[]> {
  const { failure: prefix = LIFECYCLE_PROOF_FAILURE, ...gateOptions } = options
  // Lifecycle evidence must actually execute, never reuse a prior product proof.
  const results = await runGates(
    gates.map((gate) => ({ ...gate, inputs: undefined })),
    directory,
    log,
    gateOptions,
  )
  const failure = results.find((result) => !result.passed)
  if (failure) {
    throw new Error(`${prefix}:\n${failure.output}`)
  }
  return results.map((result) => result.output)
}

async function seedFixtures(check: ExecutionCheck, directory: string): Promise<void> {
  await forEachSequentially(check.fixtures ?? [], async (fixture) => {
    // executionBaselineIssues already audited the source as a tracked regular file at this ref.
    const source = join(directory, fixture.source)
    await safeTarget(directory, fixture.target)
    const target = join(directory, fixture.target)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  })
}

/**
 * Refuse a fixture target that traverses a link, special file or regular file,
 * or that names an existing directory; failures cite only the plan-relative
 * target, never the disposable checkout path.
 */
async function safeTarget(directory: string, target: string): Promise<void> {
  const parts = target.split("/")
  await foldSequentially(parts, directory, async (parent, part, index) => {
    const path = join(parent, part)
    const info = await lstatIfPresent(path)
    if (!info) {
      return path
    }
    if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
      throw new Error(`Execution fixture target traverses a link or special file: ${target}`)
    }
    const last = index === parts.length - 1
    if (!(last || info.isDirectory())) {
      throw new Error(`Execution fixture target traverses a non-directory: ${target}`)
    }
    if (last && !info.isFile()) {
      throw new Error(`Execution fixture target is not a regular file: ${target}`)
    }
    return path
  })
}

/**
 * Record the fresh checkout's exact bytes, mode and type of each distinct
 * cited constraint source before any fixture or action runs.
 */
function pinSources(directory: string, sources: string[]): Promise<SnapshotEntry[]> {
  return mapSequentially(new Set(sources), (path) => snapshotEntry(directory, path))
}

/**
 * Fail unless every pinned constraint source still matches the witness ref in
 * the index and working tree (a deletion, mode or type change is a diff) and
 * still has the exact bytes the fresh checkout wrote: Git's own comparison
 * applies clean filters and eol normalization, which could hide a rewrite.
 */
async function assertSourcesUnchanged(directory: string, pinned: SnapshotEntry[]): Promise<void> {
  if (pinned.length === 0) {
    return
  }
  const [tracked, current] = await Promise.all([
    changedTrackedPaths(
      directory,
      pinned.map((entry) => entry.path),
    ),
    pinSources(
      directory,
      pinned.map((entry) => entry.path),
    ),
  ])
  const rewritten = pinned
    .filter((entry, index) => JSON.stringify(entry) !== JSON.stringify(current[index]))
    .map((entry) => entry.path)
  const changed = [...new Set([...tracked, ...rewritten])].sort(compareCodeUnits)
  if (changed.length > 0) {
    throw new Error(
      `Execution fixtures or actions changed constraint sources before they were proven: ${changed.join(", ")}`,
    )
  }
}

/**
 * Tracked paths (optionally limited to `paths`) whose index or working-tree
 * state differs from HEAD, including deletions, mode and type changes, each
 * named by its own path because rename detection is off. Untracked additions
 * are not reported. {@link SNAPSHOT_DIFF} still applies clean filters and eol
 * normalization, so exact source bytes are compared separately.
 */
async function changedTrackedPaths(directory: string, paths: string[] = []): Promise<string[]> {
  // Literal pathspecs: a cited `[id]` must never match a sibling file `i` as a glob.
  const names = [LITERAL_PATHSPECS, ...SNAPSHOT_DIFF, "--name-only", "-z", "--no-renames"]
  const scope = ["HEAD", "--", ...paths]
  // Without --exit-code a name-only diff exits 0 whether or not paths differ.
  const results = await Promise.all([
    git(directory, [...names, ...scope]),
    git(directory, [...names, "--cached", ...scope]),
  ])
  const failed = results.find((result) => result.code !== 0)
  if (failed) {
    throw new Error(`Tracked source comparison failed: ${failed.stderr.trim()}`)
  }
  return [
    ...new Set(
      results
        .map((result) => result.stdout)
        .join("")
        .split("\0")
        .filter(Boolean),
    ),
  ].sort(compareCodeUnits)
}

/**
 * Run witness, preflight or replay `work` in an {@link isolatedCheckout} of
 * `ref` while the source repository's shared refs, worktree registrations,
 * config, hooks and info stay fixed: a linked worktree writes those into the
 * common Git directory, where no checkout snapshot can see them. The checkout
 * is registered before the first read and removed after the last; a branch it
 * holds is never exempt as owned elsewhere, concurrent detached host
 * disposable checkouts rooted at any worktree of the repository (see
 * {@link sharedHostScratchRoot}) are never attributed to `work`, and the
 * options' `scope` names who ran it in a violation.
 */
function guardedCheckout<T>(
  root: string,
  ref: string,
  work: (directory: string) => Promise<T>,
  options: IsolatedCheckoutOptions,
): Promise<T> {
  const label = capitalized(options.scope)
  const guarded = async (directory: string) => {
    const [before, guardedPath, hostScratch] = await Promise.all([
      sharedGitState(root),
      realOrListedPath(directory),
      sharedHostScratchRoot(),
    ])
    const changesSince = (after: SharedGitState) =>
      sharedGitStateChanges(before, after, guardedPath, hostScratch)
    let result: T
    try {
      result = await work(directory)
    } catch (error) {
      // A failing command may still have mutated the source repository; report both.
      const changes = await sharedGitState(root).then(changesSince, () => [])
      if (changes.length === 0) {
        throw error
      }
      throw new Error(
        `${errorMessage(error)}\n${label} also changed shared Git state: ${changes.join("; ")}`,
        { cause: error },
      )
    }
    const changes = changesSince(await sharedGitState(root))
    if (changes.length > 0) {
      throw new Error(`${label} changed shared Git state: ${changes.join("; ")}`)
    }
    return result
  }
  return isolatedCheckout(root, ref, guarded, options)
}

async function assertWitnessRecord(directory: string, recordPrefix: string): Promise<void> {
  if (await planRecordsDirty(directory, recordPrefix)) {
    throw new Error("Execution witness changed the approved plan record")
  }
}

export {
  assertSourcesUnchanged,
  assertWitnessRecord,
  changedTrackedPaths,
  guardedCheckout,
  pinSources,
  prove,
  seedFixtures,
}
