/** Await a framed final report containing `text`, delivered by background work when it settles. */
export function awaitReportContaining(
  reports: string[],
  reportWaiters: Array<(text: string) => void>,
  text: string,
): Promise<string> {
  const delivered = reports.find((report) => report.includes(text))
  if (delivered !== undefined) {
    return Promise.resolve(delivered)
  }
  return new Promise((resolve) => {
    const wait = (report: string): void => {
      if (report.includes(text)) {
        resolve(report)
      } else {
        reportWaiters.push(wait)
      }
    }
    reportWaiters.push(wait)
  })
}

/** The displayed text of the latest parent-conversation notice. */
export function lastNoticeText(notices: Record<string, unknown>[]): string | undefined {
  const last = notices.filter((notice) => notice.sessionID === "parent").at(-1)
  if (last === undefined) {
    return undefined
  }
  return String(last.description)
}

/** Await a parent-conversation command notice whose displayed text contains `text`. */
export function awaitNoticeContaining(
  notices: Record<string, unknown>[],
  noticeWaiters: Array<() => void>,
  text: string,
): Promise<Record<string, unknown>> {
  const matching = () =>
    notices.find(
      (notice) => notice.sessionID === "parent" && String(notice.description).includes(text),
    )
  return new Promise((resolve) => {
    const check = (): void => {
      const found = matching()
      if (found) {
        resolve(found)
      } else {
        noticeWaiters.push(check)
      }
    }
    check()
  })
}

/** Await the framed final report delivered after a background run settles. */
export function awaitReport(
  reports: string[],
  reportWaiters: Array<(text: string) => void>,
): Promise<string> {
  const last = reports.at(-1)
  if (last !== undefined) {
    return Promise.resolve(last)
  }
  return new Promise((resolve) => reportWaiters.push(resolve))
}
