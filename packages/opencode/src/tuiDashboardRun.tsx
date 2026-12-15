import { runIsStoppable } from "@makina/core/checkpointLock.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { canRequestStop, executionMayBeLive, runRefusal } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { RUN_ADMISSION_GRACE_MS } from "@makina/core/nowAction.ts"
import { READABLE_TOAST_DURATION_MS, RUN_ADMISSIONS_REGISTRY } from "./tuiCommand.ts"
import type { DashboardReload, MakinaDashboardProps } from "./tuiDashboardModel.tsx"
import { selectedModelRef, showModelRequiredToast } from "./tuiModel.ts"

/** The checkpoint identity a run request was sent against, to tell a new checkpoint from it. */
interface CheckpointIdentity {
  sessionId?: string
  startedAt: number
  updatedAt: number
}

/**
 * A run request being admitted. `sessionId` is the session the command was
 * sent to (absent while the request itself is still in flight, which never
 * expires), `baseline` is the checkpoint the plan already had when the command
 * was sent (absent for a plan without one), and `expiresAt` ends the
 * deduplication window.
 */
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
}

/**
 * Request a run for `plan` unless it is refused (a proposal, a possibly live
 * run or a landed plan). Each checkout and slug admits one request at a time:
 * a press while a request is in flight, or within RUN_ADMISSION_GRACE_MS after
 * its command was sent and before the plan shows the run (live execution or a
 * new checkpoint naming the request's session), is reported but creates no
 * duplicate run session or model turn. A failed request releases the guard
 * at once; a press after the window expires reuses the recorded session when
 * the host still has it.
 */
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
    props.context.ui.toast.show({
      title: "Makina run already requested",
      message: `${plan.slug}: a run request is already being admitted; the dashboard updates when the run starts.`,
      variant: "info",
    })
    return
  }
  const baseline = checkpointIdentity(plan)
  admissions.set(key, { expiresAt: Number.POSITIVE_INFINITY })
  const sessionId = await requestDashboardRun(options, pending?.sessionId)
  if (sessionId) {
    admissions.set(key, {
      sessionId,
      baseline,
      expiresAt: Date.now() + RUN_ADMISSION_GRACE_MS,
    })
  } else {
    admissions.delete(key)
  }
}

/**
 * Send `/makina-implement` for `plan` and return the session it was sent to,
 * or undefined when no command was sent (no model, or the host refused). A
 * failure after the command was sent is reported without disowning the sent
 * request, so the admission guard stays in place.
 */
async function requestDashboardRun(
  options: DashboardRunRequest,
  previousSessionId: string | undefined,
): Promise<string | undefined> {
  const { props, plan, reload } = options
  let sent: string | undefined
  try {
    const sessionId = await runSessionId(props, plan, previousSessionId)
    if (!sessionId) {
      return undefined
    }
    let delivery: "queue" | "steer"
    if (props.context.data.session.status(sessionId) === "running") {
      delivery = "queue"
    } else {
      delivery = "steer"
    }
    await props.context.client.session.command({
      [SESSION_ID_FIELD]: sessionId,
      name: IMPLEMENT_COMMAND_NAME,
      text: plan.slug,
      delivery,
    })
    sent = sessionId
    if (props.context.ui.tabs.enabled()) {
      props.context.ui.tabs.focus(sessionId)
    }
    let choice8: "Queued" | "Sent"
    if (delivery === "queue") {
      choice8 = "Queued"
    } else {
      choice8 = "Sent"
    }
    props.context.ui.toast.show({
      title: "Makina run requested",
      message: `${choice8} /${IMPLEMENT_COMMAND_NAME} ${plan.slug} in its session; the session says when the run starts or why it did not, and the dashboard updates as checkpoints change.`,
      variant: "info",
    })
    await reload()
  } catch (cause) {
    let choice9: "Makina run requested; follow-up UI failed" | "Could not start Makina run"
    if (sent) {
      choice9 = "Makina run requested; follow-up UI failed"
    } else {
      choice9 = "Could not start Makina run"
    }
    props.context.ui.toast.show({
      title: choice9,
      message: errorMessage(cause),
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
  }
  return sent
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
  const created = await props.context.client.session.create({
    [PARENT_ID_KEY]: props.sessionID,
    title: `[makina] run ${plan.slug}`,
    location: { directory: props.root },
    model,
  })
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
  try {
    await requestStop(props.root, plan.slug, "dashboard")
  } catch (cause) {
    // Like /makina-stop, only a re-probe proving the run is gone turns a failed
    // request into "already finished"; an indeterminate probe never hides it.
    if (await runIsStoppable(props.root, plan.slug)) {
      props.context.ui.toast.show({
        title: "Could not request stop",
        message: errorMessage(cause),
        variant: "error",
        duration: READABLE_TOAST_DURATION_MS,
      })
      return
    }
    props.context.ui.toast.show({
      title: "Nothing to stop",
      message: `${plan.slug} already finished; nothing to stop.`,
      variant: "info",
    })
    await reload()
    return
  }
  props.context.ui.toast.show({
    title: "Stop requested",
    message: `${plan.slug} interrupts active work, then stops.`,
    variant: "info",
  })
  await reload()
}

export { requestDashboardStop, startDashboardRun }
