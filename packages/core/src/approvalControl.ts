/**
 * Kill-switch control for plan approvals running as host-owned background work: the approval kind
 * of {@link startControl}. Each approval registers a lock keyed by repository identity, so every
 * checkout of one repository sees the same approvals; the kill switch finds live approvals there
 * and writes a stop marker that aborts the approval. Landed plans stay approved. The control
 * also covers admission of the run requested by `--start`.
 */

import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import {
  type BackgroundControl,
  type ControlKind,
  type ControlTarget,
  controlDir,
  controlStopPath,
  liveControls,
  requestControlStop,
  startControl,
  writeControlLock,
} from "./backgroundControl.ts"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import type { CleanupFailure } from "./gitWorktree.ts"
import { tellStateChange } from "./stateChange.ts"

/** Abort reason recorded when the kill switch stops an approval. */
const APPROVAL_STOP_REASON = "plan approval stopped by the Makina kill switch"

const APPROVAL: ControlKind = {
  directory: "approval",
  stopReason: APPROVAL_STOP_REASON,
  finished: "the plan approval already finished",
}

/**
 * A running approval the kill switch can stop. `label` names the plan branch or
 * draft the approval was started for, read from its lock; it is absent when the lock
 * cannot be read, and `lockError` then marks that lock as unverifiable.
 */
type ApprovalStopTarget = ControlTarget

/** What separates the branches in the label of an approval of several batches. */
const APPROVAL_LABEL_SEPARATOR = ", "

/** What an approval registered under `label` approves: its planning branches, or `legacy/<draft>`. */
function approvalTargets(label: string | undefined): string[] {
  if (label === undefined || label === "") {
    return []
  }
  if (label.startsWith(PLANNING_BRANCH_PREFIX)) {
    return label.split(APPROVAL_LABEL_SEPARATOR)
  }
  return [`${LEGACY_APPROVAL_PREFIX}${label}`]
}

/** A registered approval's cancellation signal and its release. */
type ApprovalControl = BackgroundControl

/**
 * Directory holding live approval locks and stop markers for the repository
 * identified by `repository`, shared by all of its checkouts.
 */
function approvalControlDir(repository: string): string {
  return controlDir(APPROVAL, repository)
}

/** Stop marker for one approval in `repository`; its watcher aborts the approval once it appears. */
function approvalStopPath(repository: string, token: string): string {
  return controlStopPath(APPROVAL, repository, token)
}

/** Tuning and diagnostics for one approval's control. */
interface ApprovalControlOptions {
  /** Interval between stop-marker probes. */
  pollIntervalMs?: number
  /** Receives each failed dispose step; dispose itself never rejects. */
  onCleanupFailure?: CleanupFailure
}

/**
 * Register an approval started in `checkout` under its repository identity
 * and watch for its stop marker. The returned signal aborts when the kill switch
 * requests a stop or the parent signal aborts; callers must dispose the control
 * once the approval settles. Dispose always resolves, so a cleanup failure never
 * replaces the approval's own outcome; each failed step goes to `onCleanupFailure`.
 * `label` names the approval for the person (its plan branch or draft) in stop outcomes;
 * the random token identifies it only internally.
 */
async function startApprovalControl(
  checkout: string,
  parent: AbortSignal,
  label: string,
  options: ApprovalControlOptions = {},
): Promise<ApprovalControl> {
  const control = await startControl(APPROVAL, checkout, parent, { ...options, label })
  tellStateChange()
  return {
    ...control,
    dispose: async () => {
      await control.dispose()
      tellStateChange()
    },
  }
}

/**
 * Exclusively write `token`'s lock naming this process and the approval `label`, recreating a
 * concurrently removed directory a bounded number of times. `afterDirectory` exists only so tests
 * can force that race deterministically.
 */
function writeApprovalLock(
  repository: string,
  token: string,
  label: string,
  afterDirectory?: () => Promise<void>,
): Promise<void> {
  return writeControlLock(APPROVAL, repository, { token, label }, afterDirectory)
}

/**
 * Approvals whose lock names a live process, or whose lock cannot be judged;
 * an unverifiable lock fails toward stopping, so it never hides a live approval.
 * Approvals started from any checkout of `checkout`'s repository are listed.
 */
function liveApprovals(checkout: string, repository?: string): Promise<ApprovalStopTarget[]> {
  return liveControls(APPROVAL, checkout, repository)
}

/**
 * Write the stop marker for a live approval, started from any checkout of `checkout`'s repository.
 * @throws {Error} When the approval's lock is gone, so a finished approval is never reported
 * stopped, or with the real cause when the lock's presence cannot be determined.
 */
function requestApprovalStop(checkout: string, token: string): Promise<void> {
  return requestControlStop(APPROVAL, checkout, token)
}

export type { ApprovalControl }
export {
  APPROVAL_LABEL_SEPARATOR,
  APPROVAL_STOP_REASON,
  approvalControlDir,
  approvalStopPath,
  approvalTargets,
  liveApprovals,
  requestApprovalStop,
  startApprovalControl,
  writeApprovalLock,
}
