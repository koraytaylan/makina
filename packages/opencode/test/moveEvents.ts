import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"

/** An abortable host-shaped event stream with observable subscription cleanup. */
export function moveEvents() {
  const subscribers = new Set<ReadableStreamDefaultController<unknown>>()
  return {
    active: () => subscribers.size,
    emit: (event: unknown) => {
      for (const subscriber of subscribers) {
        subscriber.enqueue(event)
      }
    },
    close: () => {
      for (const subscriber of subscribers) {
        subscriber.close()
      }
      subscribers.clear()
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => {
        let cleanup = () => undefined
        return new ReadableStream<unknown>({
          start: (controller) => {
            const abort = () => {
              if (subscribers.delete(controller)) {
                controller.close()
              }
            }
            subscribers.add(controller)
            signal.addEventListener("abort", abort, { once: true })
            cleanup = () => {
              subscribers.delete(controller)
              signal.removeEventListener("abort", abort)
            }
            if (signal.aborted) {
              abort()
            }
          },
          cancel: () => cleanup(),
        })
      },
    } as unknown as PluginContext["event"],
  }
}
