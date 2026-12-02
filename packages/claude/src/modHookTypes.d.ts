/**
 * Hand-declared hook chain of the Claude Code function-hook API: what a hook body receives and what `on` returns. It
 * sits beside modTypes.d.ts on the same terms: only what the mod uses is declared.
 */

import type { ModCompactResult } from "./modRoleTypes.js"
import type { ModHookContext } from "./modTypes.js"

/** Who issued a tool call: the plugin that owns the tool, or the core engine for model calls. */
interface ModOrigin {
  readonly plugin: string
}

/** Continues the hook chain, resolving to what it answered; `origin` is present on tool.call and tool.check only. */
type ModNext<E, R> = ((event: E) => Promise<R>) & { readonly origin?: ModOrigin }

/** What a hook's `next` resolves to, for the events whose answer a mod reads. */
interface ModResults {
  readonly "session.compact": ModCompactResult
}

/** The answer `next` gives for one event. */
type ModResult<K> = K extends keyof ModResults ? ModResults[K] : unknown

/** A hook body: it receives `$`, the event, and `next` to continue the hook chain. */
type ModHandler<E, R = unknown> = (
  $: ModHookContext,
  event: E,
  next: ModNext<E, R>,
) => Promise<unknown>

/** What `next` also carries in a `.catch` handler: whether the failed hook had already called it. */
interface ModCaught {
  readonly called: boolean
}

/** The registration `on` returns: `.catch` sets what answers when the hook fails, since a gate otherwise fails open. */
interface ModRegistration<E, R> {
  readonly catch: (
    handler: ($: ModHookContext, event: E, next: ModNext<E, R> & ModCaught) => unknown,
  ) => void
}

/** Events whose hook streams: the loader requires an async generator that yields the chunks and returns the result. */
type ModStreamEvent = "turn.step"

/** Continues a streaming hook chain; the chunks it yields and its return value come back through `yield*`. */
type ModStreamNext<E> = (event: E) => AsyncGenerator<unknown, unknown, undefined>

/** A streaming hook body, an async generator over the chain's chunks. */
type ModStreamHandler<E> = (
  $: ModHookContext,
  event: E,
  next: ModStreamNext<E>,
) => AsyncGenerator<unknown, unknown, undefined>

export type {
  ModCaught,
  ModHandler,
  ModNext,
  ModRegistration,
  ModResult,
  ModStreamEvent,
  ModStreamHandler,
}

/** What a Pane's render knows of its seat: `bodyColumns` cells across, and the rows of its room. */
export interface ModPaneProps {
  readonly bodyColumns?: unknown
  readonly placement?: unknown
  readonly scroll?: { readonly bodyRows?: unknown }
}
