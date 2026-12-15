/** Role child spawning: model and capability refusals, creation, checkout placement and setup cleanup. */

import { CHILD_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { prepareHostConfiguration } from "./hostConfigurationHold.ts"
import { journalEvent, journalFailure } from "./journal.ts"
import { ignoreRejection } from "./noop.ts"
import { readableTreeRules } from "./roleCheckoutOnly.ts"
import { disposeRoleEnvironment, isolateRoleEnvironment } from "./roleEnvironment.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { asSessionLost, describeHostError, isSessionLostError } from "./sessionFailure.ts"
import type { SessionSpec } from "./sessionShapes.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  type SpawnOptions,
} from "./sessions.ts"
import { bindVerification } from "./verification.ts"

/** Refusal raised when the host cannot relocate a role child into its checkout. */
const MOVE_UNAVAILABLE_REFUSAL = "refused: host cannot move role children into their worktrees"
/** Refusal raised when the host cannot give a role child an isolated build environment. */
const ENVIRONMENT_UNAVAILABLE_REFUSAL = "refused: host cannot isolate role child build environments"

/** Spawn a role subagent session on the configured model. */
async function spawnSession(api: SessionApi, options: SpawnOptions): Promise<string> {
  if (typeof options.model !== "string" || options.model.trim() === "") {
    throw new Error(
      "refused: spawning a model-less child session — pass the role's configured model (a model-less session runs on an arbitrary catalog default)",
    )
  }
  if (!api.modelGrammar.accepts(options.model)) {
    throw new Error(api.modelGrammar.invalid("role model", options.model))
  }
  const move = api.move?.bind(api)
  if (!(move || api.bindsCheckoutAtCreate)) {
    throw new Error(MOVE_UNAVAILABLE_REFUSAL)
  }
  if (!api.interrupt) {
    throw new Error("refused: host cannot cancel role child execution")
  }
  const isolate = api.environment?.bind(api)
  if (!isolate) {
    throw new Error(ENVIRONMENT_UNAVAILABLE_REFUSAL)
  }
  await roleMilestone(api, options.parentID, "Creating a role session in its checkout.", {
    stage: "setup",
  })
  // Before the host's session exists, so the host never sees a placeholder appear under a session located there.
  await prepareHostConfiguration(options.directory)
  const session = await createRoleSession(api, options)
  journalEvent("role.start", {
    sessionId: session.id,
    title: options.title,
    model: options.model,
    directory: options.directory,
    permissions: options.permissions,
  })
  try {
    options.signal?.throwIfAborted()
    await prepareRoleSession(api, { move, isolate }, options, session.id)
  } catch (error) {
    journalFailure("role setup", error, { sessionId: session.id })
    const primary = asSessionLost(error, "a role session disappeared during setup")
    const cleanupFailures = await discardFailedRoleSession(api, session.id)
    if (cleanupFailures.length === 0) {
      throw primary
    }
    // Name the actual setup failure first; the cause chain keeps session-loss
    // detection, and the leaked-child failures stay reported rather than swallowed.
    const message = describeHostError(primary)
    // Biome's useErrorCause ignores the options argument of AggregateError, so the
    // cause is defined as the same non-enumerable own property the options set.
    throw Object.defineProperty(
      new AggregateError([primary, ...cleanupFailures], message),
      "cause",
      {
        value: primary,
        writable: true,
        configurable: true,
      },
    )
  }
  return session.id
}

/**
 * Remove a child whose setup failed and dispose its environment, collecting
 * (never throwing) cleanup failures so they cannot replace the setup error.
 * An already-deleted child needs no removal and is not a failure.
 */
async function discardFailedRoleSession(api: SessionApi, sessionId: string): Promise<unknown[]> {
  const failures: unknown[] = []
  const run = async (ignoreLoss: boolean, step: () => Promise<unknown>): Promise<void> => {
    try {
      await step()
    } catch (error) {
      if (!(ignoreLoss && isSessionLostError(error))) {
        failures.push(error)
      }
    }
  }
  const id = { [SESSION_ID_FIELD]: sessionId }
  const interrupt = api.interrupt?.bind(api)
  if (interrupt !== undefined) {
    await run(true, () =>
      boundedHostRequest(
        (signal) => interrupt({ ...id, resume: false }, { signal }),
        HOST_REQUEST_TIMEOUT_MS,
      ),
    )
  }
  await run(true, () =>
    boundedHostRequest((signal) => api.remove(id, { signal }), HOST_REQUEST_TIMEOUT_MS),
  )
  await run(false, () => disposeRoleEnvironment(api, sessionId))
  return failures
}

/** Host capabilities spawnSession verified before creating a role child. */
interface RoleSetupCapabilities {
  /** Absent only on a host that binds the checkout at create. */
  move: NonNullable<SessionApi["move"]> | undefined
  isolate: NonNullable<SessionApi["environment"]>
}

/** Move, isolate, authorize and announce one freshly created role child. */
async function prepareRoleSession(
  api: SessionApi,
  capabilities: RoleSetupCapabilities,
  options: SpawnOptions,
  sessionId: string,
): Promise<void> {
  if (capabilities.move) {
    await moveSessionToDirectory(api, capabilities.move, sessionId, options)
  } else {
    await boundedHostRequest(
      (signal) => verifySessionDirectory(api, sessionId, options.directory, signal),
      HOST_REQUEST_TIMEOUT_MS,
      undefined,
      options.signal,
    )
  }
  await roleMilestone(api, options.parentID, "Isolating the role's environment.", {
    stage: "setup",
  })
  await isolateRoleEnvironment(api, capabilities.isolate, sessionId, options)
  if (options.verification) {
    bindVerification(
      sessionId,
      options.directory,
      options.verification,
      options.unrestrictedVerification,
    )
  }
  await roleMilestone(
    api,
    options.parentID,
    options.startedMessage ?? `${options.title} started on ${options.model} (${sessionId}).`,
    {
      [CHILD_SESSION_ID_KEY]: sessionId,
      model: options.model,
      stage: "started",
    },
  )
}

/**
 * Create a role child under its parent when that parent still exists. A host
 * deletion removes the parent's session tree, so a resumed stage must be able
 * to spawn a durable replacement instead of failing every new role with
 * `Session.NotFoundError`.
 * @throws The `options.signal` reason when it was aborted before the session was created.
 */
async function createRoleSession(api: SessionApi, options: SpawnOptions): Promise<{ id: string }> {
  const parentId = await liveParentId(
    api,
    api.roleParent?.(options.parentID) ?? options.parentID,
    options.signal,
  )
  // An abort that arrived while the spawn prepared or looked up its parent ends it before the host creates a session.
  options.signal?.throwIfAborted()
  try {
    return await createChildSession(api, options, parentId)
  } catch (error) {
    if (!(parentId && isSessionLostError(error))) {
      throw error
    }
    options.signal?.throwIfAborted()
    return createChildSession(api, options, undefined)
  }
}

async function liveParentId(
  api: SessionApi,
  parentId: string,
  cancelSignal?: AbortSignal,
): Promise<string | undefined> {
  try {
    await boundedHostRequest(
      (signal) => api.get({ [SESSION_ID_FIELD]: parentId }, { signal }),
      HOST_REQUEST_TIMEOUT_MS,
      undefined,
      cancelSignal,
    )
    return parentId
  } catch (error) {
    // A transient read failure preserves the normal parented spawn; only a
    // proven missing session authorizes a parentless replacement.
    if (isSessionLostError(error)) {
      return undefined
    }
    return parentId
  }
}

const CREATE_ABORT_SETTLE_MS = 50

async function cleanupAbortedCreate(
  api: SessionApi,
  created: Promise<{ id: string }>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = await Promise.race([
    created.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), CREATE_ABORT_SETTLE_MS)
    }),
  ]).finally(() => clearTimeout(timer))
  if (settled !== undefined) {
    await discardFailedRoleSession(api, settled.id)
    return
  }
  ignoreRejection(created.then(({ id }) => discardFailedRoleSession(api, id)))
}

async function createChildSession(
  api: SessionApi,
  options: SpawnOptions,
  parentId: string | undefined,
): Promise<{ id: string }> {
  const spec: SessionSpec = {
    title: `${options.title} · ${options.model}`,
    parentId,
    directory: options.directory,
    // A host enforcing the checkout-only rule natively must also let the role read its readable trees.
    rules: [...options.permissions, ...readableTreeRules(options.readable ?? [])],
    model: options.model,
    ...(options.task !== undefined && { task: options.task }),
  }
  let created: Promise<{ id: string }> | undefined
  try {
    return await boundedHostRequest(
      (signal) => {
        created = api.create(spec, { signal })
        return created
      },
      HOST_REQUEST_TIMEOUT_MS,
      undefined,
      options.signal,
    )
  } catch (error) {
    if (created !== undefined) {
      await cleanupAbortedCreate(api, created)
    }
    throw error
  }
}

/**
 * Move a freshly created role child into its checkout and verify the host
 * reports it there before any work is admitted; spawnSession reports a child
 * that vanished here as a lost session the owning stage retries afresh.
 */
async function moveSessionToDirectory(
  api: SessionApi,
  move: NonNullable<SessionApi["move"]>,
  sessionId: string,
  options: Pick<SpawnOptions, "directory" | "signal">,
): Promise<void> {
  await boundedHostRequest(
    async (signal) => {
      await move(
        { [SESSION_ID_FIELD]: sessionId, directory: options.directory, delivery: "steer" },
        { signal },
      )
      await api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal })
      await verifySessionDirectory(api, sessionId, options.directory, signal)
    },
    HOST_REQUEST_TIMEOUT_MS,
    undefined,
    options.signal,
  )
}

/**
 * Confirm the host reports `sessionId` in `directory`: the one check shared by a moved child and a
 * child bound at create, so neither is admitted into a checkout the host did not confirm.
 * @throws {Error} A `refused:` error naming the session when the host reports another directory.
 */
async function verifySessionDirectory(
  api: Pick<SessionApi, "get">,
  sessionId: string,
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  const info = await api.get({ [SESSION_ID_FIELD]: sessionId }, { signal })
  if (info.directory !== directory) {
    throw new Error(`refused: role child ${sessionId} did not move to ${directory}`)
  }
}

export { spawnSession }
