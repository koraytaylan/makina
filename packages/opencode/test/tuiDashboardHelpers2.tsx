import { mock } from "bun:test"
import { join } from "node:path"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import {
  INVOKING_SESSION_ID_KEY,
  MODEL_ID_KEY,
  PARENT_ID_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import { DEFAULT_BASE_BRANCH } from "@makina/core/types.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { registerMakinaDashboard } from "../src/tuiDashboardRegister.tsx"
import { root, SLUG } from "./tuiDashboardHarness.tsx"
import { FIXTURE_BASE_OID } from "./tuiDashboardHelpers1.tsx"

/** A checkpoint owned by the session that issued an earlier run of the fixture plan. */
function ownedCheckpoint(invokingSessionId: string): Checkpoint {
  return {
    slug: SLUG,
    phase: "stopped",
    [INVOKING_SESSION_ID_KEY]: invokingSessionId,
    planDir: join(root, "docs/plans", SLUG),
    baseBranch: DEFAULT_BASE_BRANCH,
    base: FIXTURE_BASE_OID,
    planBranch: "plan/widget",
    integrationWorktree: root,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  }
}

interface StoredSession {
  id: string
  [PARENT_ID_KEY]?: string
  location: { directory: string }
  metadata?: Record<string, unknown>
}

/**
 * A host store tuple whose save applies each mutation to the shared state, or,
 * when `saveError` is given, rejects every save without mutating it.
 */
function persistedStore<T>(
  state: T,
  saveError?: Error,
): [T, (mutation: (draft: T) => void) => Promise<void>] {
  return [
    state,
    (mutation) => {
      if (saveError) {
        return Promise.reject(saveError)
      }
      mutation(state)
      return Promise.resolve()
    },
  ]
}

/** Host session lookup that rejects unknown ids like a deleted session. */
function fetchSession(fetched: Record<string, StoredSession>) {
  return ({ sessionID }: { [SESSION_ID_FIELD]: string }): Promise<StoredSession> => {
    const session = fetched[sessionID]
    if (!session) {
      return Promise.reject(new Error(`unknown session ${sessionID}`))
    }
    return Promise.resolve(session)
  }
}

/** Host services for the dashboard open command, with persisted per-root session identity. */
function openHarness(options: {
  listed?: StoredSession[]
  stored?: Record<string, string>
  fetched?: Record<string, StoredSession>
  create?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Rejection of the persisted dashboard-session store's save, as a failing host storage would. */
  saveError?: Error
  /** False when the host cannot open the session panel in the current view. */
  panelOpens?: boolean
}) {
  const state = { byRoot: { ...options.stored } }
  const commands = new Map<string, () => void>()
  const opened = Promise.withResolvers<void>()
  const toasted = Promise.withResolvers<Record<string, unknown>>()
  const created = mock(
    options.create ??
      ((input: Record<string, unknown>) => Promise.resolve({ id: "created-dashboard", ...input })),
  )
  const focused: string[] = []
  const context = {
    location: { directory: root },
    data: {
      location: { default: () => ({ directory: root }) },
      session: { list: () => options.listed ?? [] },
    },
    storage: { store: () => persistedStore(state, options.saveError) },
    client: { session: { get: fetchSession(options.fetched ?? {}), create: created } },
    keymap: {
      layer: (factory: () => { commands: { id?: string; run?: () => void }[] }) => {
        for (const command of factory().commands) {
          if (command.id && command.run) {
            commands.set(command.id, command.run)
          }
        }
        return noop
      },
    },
    ui: {
      slot: () => noop,
      model: { current: () => ({ [PROVIDER_ID_KEY]: "provider", [MODEL_ID_KEY]: "model" }) },
      toast: {
        show: (toast: Record<string, unknown>) => {
          toasted.resolve(toast)
        },
      },
      tabs: {
        enabled: () => true,
        open: noop,
        focus: (id: string) => focused.push(id),
      },
      panel: {
        current: () => undefined,
        open: () => {
          opened.resolve()
          return options.panelOpens ?? true
        },
      },
    },
  } as unknown as TuiContext
  registerMakinaDashboard(context)
  return {
    async open() {
      commands.get("makina.dashboard.open")?.()
      await opened.promise
    },
    /** Run the open command and resolve with the first toast it shows. */
    openReporting() {
      commands.get("makina.dashboard.open")?.()
      return toasted.promise
    },
    state,
    created,
    focused,
  }
}

const DASHBOARD_TAG = { "makina.dashboard": true }

const UNREUSABLE_STORED_SESSIONS: { label: string; session: (root: string) => StoredSession }[] = [
  {
    label: "from another checkout",
    session: (checkout) => ({
      id: "stored",
      location: { directory: join(checkout, "other") },
      metadata: DASHBOARD_TAG,
    }),
  },
  {
    label: "without the dashboard tag",
    session: (checkout) => ({ id: "stored", location: { directory: checkout } }),
  },
]

export { DASHBOARD_TAG, openHarness, ownedCheckpoint, UNREUSABLE_STORED_SESSIONS }
