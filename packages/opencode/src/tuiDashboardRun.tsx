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
  expiresAt: number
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

/** Run requests being admitted, keyed by checkout root and slug. */
function runAdmissions(): Map<string, RunAdmission> {
  return reloadSafeRegistry(RUN_ADMISSIONS_REGISTRY, () => new Map<string, RunAdmission>())
}

/**
 * Whether the dashboard now shows the run that `admission` requested: live
 * execution, or a checkpoint naming the request's session that differs from
 * the one the plan had when the request was sent. A resumed plan's existing
 * checkpoint already names the reused session, so it never counts by itself.
 */
function admissionObserved(plan: DashboardPlan, admission: RunAdmission): boolean {
  if (executionMayBeLive(plan.execution)) {
    return true
  }
  const current = checkpointIdentity(plan)
  if (
    admission.sessionId === undefined ||
    current === undefined ||
    current.sessionId !== admission.sessionId
  ) {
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

/** Hold a request across dashboard reloads until the run is observed or its finite grace expires. */
async function startDashboardRun(options: DashboardRunRequest): Promise<void> {
  const { props, plan } = options
  const key = JSON.stringify([props.root, plan.slug])
  const admissions = runAdmissions()
  const admission = admissions.get(key)
  if (admission && admissionObserved(plan, admission)) {
    admissions.delete(key)
  }
  const refusal = runRefusal(plan)
  if (refusal) {
    props.context.ui.toast.show({
      ...refusal,
      variant: "info",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  const pending = admissions.get(key)
  if (pending && Date.now() < pending.expiresAt) {
    let message = `${plan.slug}: a run request is already being admitted; the dashboard updates when the run starts.`
    if (!Number.isFinite(pending.expiresAt)) {
      // Older plugin versions recorded neither a deadline nor the session while awaiting the host.
      pending.expiresAt = Date.now() + RUN_ADMISSION_GRACE_MS
      message = `${plan.slug}: an earlier dashboard requested this run. Check its session before trying again in two minutes.`
    }
    props.context.ui.toast.show({ title: "Makina run already requested", message, variant: "info" })
    return
  }
  const request: RunAdmission = {
    baseline: checkpointIdentity(plan),
    expiresAt: Date.now() + HOST_REQUEST_TIMEOUT_MS,
  }
  admissions.set(key, request)
  try {
    const sessionId = await runSessionId(props, plan, pending?.sessionId)
    if (sessionId && admissions.get(key) === request) {
      await dispatchDashboardRun(options, sessionId, request)
    }
  } catch (cause) {
    props.context.ui.toast.show({
      title: "Could not start Makina run",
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
  request.expiresAt = Date.now() + RUN_ADMISSION_GRACE_MS
  let name: string = IMPLEMENT_COMMAND_NAME
  let text = plan.slug
  if (retryTask !== undefined) {
    name = RETRY_TASK_COMMAND_NAME
    text = `${plan.slug} ${retryTask}`
  }
  try {
    await boundedHostRequest(
      (signal) =>
        context.client.session.command(
          {
            [SESSION_ID_FIELD]: sessionId,
            name,
            text,
            delivery,
          },
          { signal },
        ),
      HOST_REQUEST_TIMEOUT_MS,
      "command delivery timed out",
    )
  } catch (cause) {
    context.ui.toast.show({
      title: "Makina run delivery unconfirmed",
      message: `${plan.slug}: ${errorMessage(cause)}. Check session ${sessionId} before trying again.`,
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
      title: "Makina run requested",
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
      title: "Makina run requested; follow-up UI failed",
      message: errorMessage(cause),
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
  }
}

/**
 * Resume the checkpoint's available session, else the session an earlier
 * unobserved request was sent to, or create a child pinned to the selected
 * model.
 */
async function runSessionId(
  props: MakinaDashboardProps,
  plan: DashboardPlan,
  previousSessionId: string | undefined,
): Promise<string | undefined> {
  for (const id of [plan.checkpoint?.invokingSessionID, previousSessionId]) {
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
    `${plan.slug}: creating the run session timed out. Press i to try again.`,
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
