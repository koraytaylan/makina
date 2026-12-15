/** Planning file safety and commits: inspect the owned planning paths, snapshot a review scope and commit only the owned files. */

import { createHash } from "node:crypto"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { EXECUTION_DIRECTORY } from "./executionFields.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { git, gitOk } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { safePlanningParents } from "./planningBranch.ts"
import type { PlanningState } from "./planningState.ts"
import type { PlanningRun } from "./planningTypes.ts"
import { PLAN_DOCUMENTS, planRecordDir } from "./planPaths.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import { foldSequentially, forEachSequentially } from "./sequential.ts"
import { frameRecord, snapshotEntry } from "./snapshotEntries.ts"
import type { PermissionRule } from "./types.ts"

/**
 * Fail closed unless the discovery checkout still sits at `baseOid` with no
 * staged, unstaged or untracked change. Untracked files are listed explicitly,
 * so a `status.showUntrackedFiles=no` setting cannot hide a file the discovery
 * architect created in its read-only checkout.
 * @throws {Error} When discovery moved HEAD or left any change behind.
 */
async function assertDiscoveryUnchanged(directory: string, baseOid: string): Promise<void> {
  if (
    (await revParse(directory, "HEAD")) !== baseOid ||
    (await gitOk(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])) !== ""
  ) {
    throw new Error("discovery architect mutated its read-only checkout")
  }
}

function planningPermissions(root: string, paths: string[], delegate: boolean): PermissionRule[] {
  const delegateRules: PermissionRule[] = []
  if (delegate) {
    delegateRules.push({ action: MAKINA_PERMISSIONS.plan, resource: "*", effect: "allow" })
  }
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...[
      "read",
      "grep",
      "glob",
      "webfetch",
      "websearch",
      MAKINA_PERMISSIONS.validatePlan,
      // The host tool wrapper carries plugin tools; nested calls still enforce their permissions.
      "execute",
    ].map((action): PermissionRule => ({ action, resource: "*", effect: "allow" })),
    ...paths.flatMap((path) =>
      [path, join(root, path)].map(
        (resource): PermissionRule => ({ action: "edit", resource, effect: "allow" }),
      ),
    ),
    ...delegateRules,
    // Planning roles, like every factory role, reach nothing outside their own checkout.
    CHECKOUT_ONLY_RULE,
  ]
}

/**
 * Digest a review scope's tracked and untracked files. Each entry is one
 * length-framed record of path, kind, mode, size and content digest, read
 * sequentially in sorted order with bounded memory, so no mutation can shift
 * bytes between entries; a tracked file deleted from the checkout is recorded
 * as missing.
 */
async function planningSnapshot(root: string, scope: string): Promise<string> {
  const hash = createHash("sha256")
  const listed = (
    await gitOk(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", scope])
  )
    .split("\0")
    .filter(Boolean)
  const files = [...new Set(listed)].sort(compareCodeUnits)
  frameRecord(hash, String(files.length))
  await forEachSequentially(files, async (file) => {
    frameRecord(hash, JSON.stringify(await snapshotEntry(root, file)))
  })
  return hash.digest("hex")
}

async function inspectPlanningFile(root: string, path: string): Promise<string | undefined> {
  await safePlanningParents(root, path.split("/").slice(0, -1).join("/"))
  const info = await lstatIfPresent(join(root, path))
  if (info?.isSymbolicLink()) {
    throw new Error(`unsafe planning file: ${path}`)
  }
  if (info?.isFile()) {
    return path
  }
  // A directory without files falls through, so removed tracked contents still stage.
  if (info?.isDirectory() && (await inspectPlanningTree(root, path))) {
    return path
  }
  const tracked = await gitOk(root, ["ls-files", "--", path])
  if (tracked.trim()) {
    return path
  }
  return undefined
}

function planDocumentPaths(slug: string): string[] {
  return [
    ...PLAN_DOCUMENTS.map((file) => `${planRecordDir(slug)}/${file}`),
    `${planRecordDir(slug)}/${EXECUTION_DIRECTORY}`,
  ]
}

async function inspectPlanningTree(root: string, path: string): Promise<boolean> {
  // Inspect every entry, even after a match, so an unsafe later file still fails.
  return foldSequentially(
    await readdir(join(root, path)),
    false,
    async (found, name) => Boolean(await inspectPlanningFile(root, `${path}/${name}`)) || found,
  )
}

function commitPlanningFiles(
  state: PlanningState,
  run: PlanningRun,
  paths: string[],
  message: string,
): Promise<unknown> {
  return state.commits.run(run.repositoryKey, async () => {
    run.controller.signal.throwIfAborted()
    const inspected = await Promise.all(
      paths.map((path) => inspectPlanningFile(run.record.directory, path)),
    )
    const existing = inspected.filter((path) => path !== undefined)
    if (existing.length === 0) {
      throw new Error(`worker produced no owned planning files: ${paths.join(", ")}`)
    }
    await gitOk(run.record.directory, ["add", "--", ...existing])
    const diff = await gitOk(run.record.directory, [
      "diff",
      "--cached",
      "--name-only",
      "--",
      ...existing,
    ])
    if (diff.trim()) {
      // Hooks are disabled: a repository hook could fail in this dependency-free checkout
      // or rewrite the inspected model-authored files before they are committed.
      await gitOk(run.record.directory, ["commit", "--only", "-m", message, "--", ...existing])
    }
  })
}

function ownedRollbackPath(raw: string): string | undefined {
  let path = raw
  if (path.endsWith("**")) {
    path = path.slice(0, -2)
  }
  while (path.endsWith("/")) {
    path = path.slice(0, -1)
  }
  if (path === "" || path === "." || path === "..") {
    return undefined
  }
  return path
}

/**
 * Restore only `paths` in the shared planning checkout to `HEAD` (unstaging them, removing
 * untracked entries under them, and checking out any tracked entries from `HEAD`). Serialized
 * through `state.commits` so concurrent siblings' commits and uncommitted edits outside `paths`
 * are untouched and `HEAD` never moves.
 */
function restorePlanningFiles(
  state: PlanningState,
  run: PlanningRun,
  paths: readonly string[],
): Promise<void> {
  const targets = [
    ...new Set(paths.map(ownedRollbackPath).filter((path): path is string => path !== undefined)),
  ]
  if (targets.length === 0) {
    return Promise.resolve()
  }
  const { directory } = run.record
  return state.commits.run(run.repositoryKey, async () => {
    await git(directory, ["reset", "-q", "HEAD", "--", ...targets])
    await gitOk(directory, ["clean", "-fd", "--", ...targets])
    const tracked = (
      await gitOk(directory, ["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...targets])
    )
      .split("\0")
      .filter(Boolean)
    if (tracked.length > 0) {
      await gitOk(directory, ["checkout", "HEAD", "--", ...tracked])
    }
    const dirty = await gitOk(directory, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ...targets,
    ])
    if (dirty !== "") {
      throw new Error(`planning files could not be restored to HEAD: ${targets.join(", ")}`)
    }
  })
}

export {
  assertDiscoveryUnchanged,
  commitPlanningFiles,
  inspectPlanningFile,
  planDocumentPaths,
  planningPermissions,
  planningSnapshot,
  restorePlanningFiles,
}
