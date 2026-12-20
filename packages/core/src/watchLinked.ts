import { followRequestState } from "./deliverySettle.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import { gitCommonDir, repositoryRoot } from "./gitRepository.ts"
import type { WatchStart } from "./modeControl.ts"
import { runDependencies } from "./pluginAdmission.ts"
import type { ImplementDependencies } from "./pluginContract.ts"
import { recoveryCheckoutPaths } from "./recoverOwnership.ts"
import { deliveryResumeRefusal, deliveryService } from "./services.ts"
import type { WatchPorts } from "./watchSession.ts"

/** Follow a linked review with the owner's base and plan but only the watch's forge credentials. */
function linkedRequestLook(
  workflows: Pick<ImplementDependencies, "api" | "log" | "toolCalling">,
  input: Pick<WatchStart, "sessionId" | "root">,
): WatchPorts["lookLinked"] {
  return async (root, checkpoint, signal, config) => {
    const [checkout, owner, watched] = await Promise.all([
      repositoryRoot(root),
      gitCommonDir(root),
      gitCommonDir(input.root),
    ])
    if (checkout !== root || owner !== watched) {
      throw new Error(`${root} is no longer a checkout of this repository`)
    }
    const { api, log, toolCalling } = workflows
    const deps = await runDependencies(
      {
        api,
        log,
        toolCalling,
        root,
        [INVOKING_SESSION_ID_KEY]: input.sessionId,
        unattended: true,
      },
      checkpoint.slug,
    )
    recoveryCheckoutPaths(root, deps.plan, checkpoint)
    if (deps.config.baseBranch !== checkpoint.baseBranch) {
      throw new Error(`restore base_branch to ${checkpoint.baseBranch} in ${root}`)
    }
    // The owner must still name this delivery, but only the watched settings may select credentials.
    const refusal = await deliveryResumeRefusal(deps, checkpoint.delivery)
    if (refusal !== undefined) {
      throw new Error(refusal)
    }
    signal.throwIfAborted()
    const service = await deliveryService({ root: input.root, config }, checkpoint.delivery)
    return followRequestState({ ...deps, signal }, checkpoint, service)
  }
}

export { linkedRequestLook }
