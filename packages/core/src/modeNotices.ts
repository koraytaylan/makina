/** Bounded informational notices shared by auto mode and the watch. */
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import { printableExcerpt } from "./excerpt.ts"
import type { LeftPlan, ModeRun } from "./modeRuns.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"

type NoticeMode = Pick<ModeRun, "name" | "notify" | "log">

async function sendModeNotice(
  mode: NoticeMode,
  text: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await mode.notify.notice(text, signal)
    return true
  } catch (error) {
    if (!(signal.aborted && error instanceof SessionInterruptedError)) {
      mode.log(`${mode.name} could not say "${text}": ${errorMessage(error)}`)
    }
    return false
  }
}

/** Start the work while its notice is in transit; cancel and drain the notice when the work settles. */
async function withModeNotice<T>(
  mode: NoticeMode,
  text: string,
  parent: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const done = new AbortController()
  const signal = AbortSignal.any([parent, done.signal])
  const notice = sendModeNotice(mode, text, signal)
  try {
    return await work()
  } finally {
    done.abort()
    await notice
  }
}

const MAX_LEFT_PLAN_NOTICES = 5
const MAX_LEFT_PLAN_REASON_CHARACTERS = 500

/** One bounded description of the plans a mode leaves for a person. */
function leftPlanReasons(left: readonly LeftPlan[]): string[] {
  const reasons = left.slice(0, MAX_LEFT_PLAN_NOTICES).map(({ slug, reason }) => {
    let named = reason
    if (!reason.startsWith(slug)) {
      named = `${slug}: ${reason}`
    }
    return printableExcerpt(named, MAX_LEFT_PLAN_REASON_CHARACTERS)
  })
  const more = left.length - reasons.length
  if (more > 0) {
    reasons.push(`${countOf(more, "more plan")} left for you; see the dashboard for their causes`)
  }
  return reasons
}

/**
 * At most one left-plan notice in flight per mode. Watch retries a failed notice or a changed
 * reason on a later pass; auto mode makes one delivery attempt per plan. The mode's end cancels
 * and drains the request before its final report.
 */
class LeftPlanNotices {
  readonly #told = new Map<string, string>()
  readonly #done = new AbortController()
  readonly #signal: AbortSignal
  readonly #mode: NoticeMode
  readonly #retry: boolean
  #pending?: Promise<void>

  constructor(mode: NoticeMode, signal: AbortSignal, retry: boolean) {
    this.#mode = mode
    this.#retry = retry
    this.#signal = AbortSignal.any([signal, this.#done.signal])
  }

  offer(left: readonly LeftPlan[]): void {
    if (this.#pending !== undefined || this.#signal.aborted) {
      return
    }
    const fresh = left.filter(
      ({ slug, reason }) =>
        !this.#told.has(slug) || (this.#retry && this.#told.get(slug) !== reason),
    )
    if (fresh.length === 0) {
      return
    }
    const remember = () => {
      for (const { slug, reason } of fresh.slice(0, MAX_LEFT_PLAN_NOTICES)) {
        this.#told.set(slug, reason)
      }
    }
    if (!this.#retry) {
      remember()
    }
    this.#pending = sendModeNotice(
      this.#mode,
      `${this.#mode.name}: ${leftPlanReasons(fresh).join(".\n")}.`,
      this.#signal,
    )
      .then((delivered) => {
        if (delivered && this.#retry) {
          remember()
        }
      })
      .finally(() => {
        this.#pending = undefined
      })
  }

  async close(): Promise<void> {
    this.#done.abort()
    await this.#pending
  }
}

export {
  LeftPlanNotices,
  leftPlanReasons,
  MAX_LEFT_PLAN_NOTICES,
  MAX_LEFT_PLAN_REASON_CHARACTERS,
  withModeNotice,
}
