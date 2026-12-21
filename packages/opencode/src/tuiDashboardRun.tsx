import { isDeepStrictEqual } from "node:util"
import type { TaskCheckpoint } from "@makina/core/checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME, RETRY_TASK_COMMAND_NAME } from "@makina/core/commandText.ts"
import { canRequestStop, executionMayBeLive, runRefusal } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { RUN_ADMISSION_GRACE_MS } from "@makina/core/nowAction.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MS } from "@makina/core/sessions.ts"
import {
  READABLE_TOAST_DURATION_MS,
  RUN_ADMISSIONS_REGISTRY,
  stopDashboardPlan,
} from "./tuiCommand.ts"
import type { DashboardReload, MakinaDashboardProps } from "./tuiDashboardModel.tsx"
import { confirmTaskRetry } from "./tuiDashboardRetry.ts"
import { selectedModelRef, showModelRequiredToast } from "./tuiModel.ts"

/** The checkpoint identity a run request was sent against, to tell a new checkpoint from it. */
interface CheckpointIdentity {
  sessionId?: string
  startedAt: number
  updatedAt: number
}

/** The request owns this entry until replaced. A session ID means delivery was attempted. */
interface RunAdmission {
  sessionId?: string
  baseline?: CheckpointIdentity
  retryBaseline?: TaskCheckpoint
  queued?: boolean
  /** Undefined while a retry's confirmation is open. */
  expiresAt?: number
}

function checkpointIdentity(plan: DashboardPlan): CheckpointIdentity | undefined {
  const { checkpoint } = plan
  if (checkpoint) {
    return {
      sessionId: checkpoint.invokingSessionID,
      startedAt: checkpoint.startedAt,
      updatedAt: checkpoint.updatedAt,
    }
  }
  return undefined
}

/**
 * Whether the dashboard now shows the run that `admission` requested: live
 * execution, or a checkpoint naming the request's session that differs from
 * the one the plan had when the request was sent. A resumed plan's existing
 * checkpoint already names the reused session, so it never counts by itself.
 */
function admissionObserved(
  plan: DashboardPlan,
  admission: RunAdmission,
  retryTask?: string,
): boolean {
  if (retryTask !== undefined) {
    return (
      admission.sessionId !== undefined &&
      !isDeepStrictEqual(admission.retryBaseline, plan.checkpoint?.tasks[retryTask])
    )
  }
  if (executionMayBeLive(plan.execution)) {
    return true
  }
  const current = checkpointIdentity(plan)
  if (admission.sessionId === undefined || current?.sessionId !== admission.sessionId) {
    return false
  }
  const { baseline } = admission
  return (
    baseline === undefined ||
    baseline.sessionId !== current.sessionId ||
    baseline.startedAt !== current.startedAt ||
    baseline.updatedAt !== current.updatedAt
  )
}

/** The dashboard and plan a run or stop press targets, with the reload that observes its effect. */
interface DashboardRunRequest {
  props: MakinaDashboardProps
  plan: DashboardPlan
  reload: DashboardReload
  retryTask?: string
}

/** Hold until observed, or until grace has expired and any queueing session is idle. */
async function startDashboardRun(options: DashboardRunRequest): Promise<void> {
  const { props, plan, retryTask } = options
  const key = JSON.stringify(
    [props.root, plan.slug, retryTask].filter((part) => part !== undefined),
  )
  const admissions = reloadSafeRegistry(
    RUN_ADMISSIONS_REGISTRY,
    () => new Map<string, RunAdmission>(),
  )
  const admission = admissions.get(key)
  if (admission && admissionObserved(plan, admission, retryTask)) {
    admissions.delete(key)
  }
  const refusal = retryTask === undefined && runRefusal(plan)
  if (refusal) {
    props.context.ui.toast.show({
      ...refusal,
      variant: "info",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  const pending = admissions.get(key)
  if (pending && admissionHeld(props, pending)) {
    showHeldAdmission(options, pending)
    return
  }
  const request: RunAdmission = {
    baseline: checkpointIdentity(plan),
    retryBaseline: plan.checkpoint?.tasks[retryTask ?? ""],
  }
  admissions.set(key, request)
  try {
    const sessionId = await runSessionId(options, request, pending?.sessionId)
    if (sessionId && admissions.get(key) === request) {
      await dispatchDashboardRun(options, sessionId, request)
    }
  } catch (cause) {
    let title = "Could not start Makina run"
    if (retryTask !== undefined) {
      title = "Could not retry task"
    }
    props.context.ui.toast.show({
      title,
      message: errorMessage(cause),
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
  } finally {
    if (!request.sessionId && admissions.get(key) === request) {
      admissions.delete(key)
    }
  }
}

function admissionHeld(props: MakinaDashboardProps, admission: RunAdmission): boolean {
  return (
    admission.expiresAt === undefined ||
    Date.now() < admission.expiresAt ||
    (admission.queued === true &&
      admission.sessionId !== undefined &&
      props.context.data.session.status(admission.sessionId) === "running")
  )
}

function showHeldAdmission(
  { props, plan: { slug }, retryTask }: DashboardRunRequest,
  pending: RunAdmission,
): void {
  let title = "Makina run already requested"
  let message = `${slug}: a run request is already being admitted; the dashboard updates when the run starts.`
  if (retryTask !== undefined) {
    title = "Task retry already requested"
    message = `${retryTask} of ${slug}: a retry is already pending; the dashboard updates when it takes effect.`
  } else if (pending.queued && pending.sessionId) {
    message = `${slug}: a run request was sent to the queue in session ${pending.sessionId}. Check that session before trying again.`
  } else if (!Number.isFinite(pending.expiresAt)) {
    // Older plugin versions recorded neither a deadline nor the session while awaiting the host.
    pending.expiresAt = Date.now() + RUN_ADMISSION_GRACE_MS
    message = `${slug}: an earlier dashboard requested this run. Check its session before trying again in two minutes.`
  }
  props.context.ui.toast.show({ title, message, variant: "info" })
}

/** Record the target before dispatch: a missing reply cannot tell whether OpenCode queued the command. */
async function dispatchDashboardRun(
  { props, plan, reload, retryTask }: DashboardRunRequest,
  sessionId: string,
  request: RunAdmission,
): Promise<void> {
  const { context } = props
  let delivery: "queue" | "steer" = "steer"
  let verb = "Sent"
  if (context.data.session.status(sessionId) === "running") {
    delivery = "queue"
    verb = "Queued"
  }
  request.sessionId = sessionId
  request.queued = delivery === "queue"
  request.expiresAt = Date.now() + RUN_ADMISSION_GRACE_MS
  let name: string = IMPLEMENT_COMMAND_NAME
  let text = plan.slug
  let subject = "Makina run"
  if (retryTask !== undefined) {
    name = RETRY_TASK_COMMAND_NAME
    text = `${plan.slug} ${retryTask}`
    subject = "Task retry"
  }
  const input = { [SESSION_ID_FIELD]: sessionId, name, text, delivery }
  try {
    await boundedHostRequest(
      (signal) => context.client.session.command(input, { signal }),
      HOST_REQUEST_TIMEOUT_MS,
      "command delivery timed out",
    )
  } catch (cause) {
    context.ui.toast.show({
      title: `${subject} delivery unconfirmed`,
      message: `/${name} ${text}: ${errorMessage(cause)}. Check session ${sessionId} before trying again.`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  request.expiresAt = Date.now() + RUN_ADMISSION_GRACE_MS
  try {
    if (context.ui.tabs.enabled()) {
      context.ui.tabs.focus(sessionId)
    }
    context.ui.toast.show({
      title: `${subject} requested`,
      message: `${verb} /${name} ${text} in its session; the session reports the result, and the dashboard updates as checkpoints change.`,
      variant: "info",
    })
    await boundedHostRequest(
      () => reload(),
      HOST_REQUEST_TIMEOUT_MS,
      `${plan.slug}: dashboard refresh timed out`,
    )
  } catch (cause) {
    context.ui.toast.show({
      title: `${subject} requested; follow-up UI failed`,
      message: errorMessage(cause),
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
  }
}

/**
 * For a possibly live retry, send from the dashboard session so the server can check its task pool.
 * Otherwise resume from the checkpoint's available session, reuse an earlier request's session,
 * or create a child pinned to the selected model.
 */
async function runSessionId(
  { props, plan, retryTask }: DashboardRunRequest,
  request: RunAdmission,
  previousSessionId: string | undefined,
): Promise<string | undefined> {
  let liveRetrySession: string | undefined
  let key = "i"
  if (retryTask !== undefined) {
    if (!(await confirmTaskRetry(props, plan, retryTask))) {
      return undefined
    }
    key = "t"
    if (executionMayBeLive(plan.execution)) {
      liveRetrySession = props.sessionID
    }
  }
  request.expiresAt = Date.now() + HOST_REQUEST_TIMEOUT_MS
  for (const id of [liveRetrySession, plan.checkpoint?.invokingSessionID, previousSessionId]) {
    if (id && props.context.data.session.get(id)) {
      return id
    }
  }
  const model = selectedModelRef(props.context)
  if (!model) {
    showModelRequiredToast(
      props.context,
      "Makina refuses to create a run session without a selected model — the run session is where the factory's turns evolve, and a model-less session runs on an arbitrary catalog default.",
    )
    return undefined
  }
  const created = await boundedHostRequest(
    (signal) =>
      props.context.client.session.create(
        {
          [PARENT_ID_KEY]: props.sessionID,
          title: `[makina] run ${plan.slug}`,
          location: { directory: props.root },
          model,
        },
        { signal },
      ),
    HOST_REQUEST_TIMEOUT_MS,
    `${plan.slug}: creating the run session timed out. Press ${key} to try again.`,
  )
  return created.id
}

async function requestDashboardStop(options: DashboardRunRequest): Promise<void> {
  const { props, plan, reload } = options
  if (!canRequestStop(plan)) {
    return
  }
  const confirmed = await props.context.ui.dialog.confirm({
    title: `Stop ${plan.slug}?`,
    message: "Makina interrupts active work through the host, preserves landed work, then stops.",
    label: { confirm: "Stop immediately", cancel: "Keep running" },
  })
  if (!confirmed) {
    return
  }
  await stopDashboardPlan(props.context, props.root, plan.slug)
  await reload()
}

export { requestDashboardStop, startDashboardRun }
