/** A callback intentionally used when a caller has no work for an event. */
export const noop = (): undefined => undefined

/** Consume a required callback argument when the host has no logging sink. */
export const ignoreMessage = (_message: string): undefined => undefined

/** Attach a rejection handler to intentionally detached UI work. */
export const ignoreRejection = (result: unknown): void => {
  if (result instanceof Promise) {
    result.catch(noop)
  }
}
