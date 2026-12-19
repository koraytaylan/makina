/** Check the request and its branch before a feedback round spends work and again before publishing. */
import { DeliveryFaultError } from "./deliveryFaultError.ts"
import { deliveryStep, type FaultScene } from "./deliveryFaults.ts"
import { assertRequestTarget } from "./deliveryLook.ts"
import { withRequestRead } from "./deliverySettle.ts"
import { type ReviewCheckpoint, requestName, type Settlement } from "./deliverySettlement.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { pushCommit, remoteBranchHead } from "./gitRemote.ts"
import { branchHead, revParse } from "./gitRepository.ts"
import { type DeliveryService, deliveryService } from "./services.ts"

/**
 * Refuse a push of anything but the head the gates passed on: the plan branch and the plan checkout
 * must both be there, and the request's branch must not be the base branch.
 */
async function assertPushable(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  head: string,
): Promise<void> {
  const { branch } = checkpoint.delivery
  if (branch === deps.config.baseBranch) {
    throw new DeliveryFaultError(
      `the request's branch ${branch} is the base branch, and makina never pushes to the base branch`,
    )
  }
  const tip = await branchHead(deps.root, checkpoint.planBranch)
  const checkout = await revParse(checkpoint.integrationWorktree, "HEAD")
  if (tip !== head || checkout !== head) {
    throw new DeliveryFaultError(
      `the plan branch ${checkpoint.planBranch} is at ${shortOid(tip)} (plan checkout ${shortOid(checkout)}), not the answer ${shortOid(head)} the final plan gates passed on; nothing was pushed`,
    )
  }
}

function assertDeliveredHead(checkpoint: ReviewCheckpoint, actual: string): void {
  const { branch, head } = checkpoint.delivery
  if (actual !== head) {
    throw new DeliveryFaultError(
      `the request branch ${branch} is at ${shortOid(actual)} instead of the delivered head ${shortOid(head)}. Check the branch and resolve the feedback by hand if the change was intentional`,
    )
  }
}

function assertOpenFeedback({ deps, checkpoint, request }: Settlement): void {
  const { round } = checkpoint.delivery
  if (request.state === "merged" && round?.gated) {
    throw new DeliveryFaultError(
      `the ${requestName(checkpoint.delivery)} is merged. Check the saved answer ${shortOid(round.kept)} on ${checkpoint.planBranch}. A named resume verifies and lands the merge without pushing the answer, keeping the branch and checkout for you`,
    )
  }
  if (request.state !== "open") {
    throw new DeliveryFaultError(
      `the ${requestName(checkpoint.delivery)} is ${request.state}. Check the saved answer on ${checkpoint.planBranch} before continuing`,
    )
  }
  assertRequestTarget(request, deps.config.baseBranch)
}

/** A request can still name its last head after the branch was deleted. Check Git before any role. */
async function checkFeedbackBranch({
  deps,
  checkpoint,
  service,
  request,
}: Settlement): Promise<void> {
  assertDeliveredHead(checkpoint, request.head)
  const remote = await remoteBranchHead(
    deps.root,
    service.pushUrl,
    checkpoint.delivery.branch,
    deps.signal,
  )
  assertDeliveredHead(checkpoint, remote)
}

/** A reviewed answer that still needs its gates can spend more role work on a gate correction. */
function checkBeforeGates(deps: FactoryDeps, checkpoint: ReviewCheckpoint) {
  return withRequestRead(deps, checkpoint, {
    act: (service, request) => {
      const settlement = { deps, checkpoint, service, request }
      assertOpenFeedback(settlement)
      return checkFeedbackBranch(settlement)
    },
  })
}

async function roundService(
  answer: Pick<Settlement, "deps" | "checkpoint">,
  head: string,
  existing?: DeliveryService,
) {
  const { deps, checkpoint } = answer
  const scene: FaultScene = {
    remote: deps.config.delivery?.remote ?? "",
    urls: [],
    baseBranch: deps.config.baseBranch,
    branch: checkpoint.delivery.branch,
    commit: head,
  }
  const service = await deliveryStep("service", scene, () =>
    deliveryService(deps, checkpoint.delivery, existing),
  )
  const known: FaultScene = {
    ...scene,
    urls: [service.pushUrl, service.fetchUrl],
    forge: { name: service.forge.name, noun: service.forge.requestNoun, settings: service.kind },
  }
  return { service, known }
}

/** Push only on the delivered head. A crash can leave the answer already on the request. */
async function pushAnswer(
  answer: Pick<Settlement, "deps" | "checkpoint">,
  head: string,
): Promise<DeliveryService> {
  const { deps, checkpoint } = answer
  const { delivery } = checkpoint
  const { service, known } = await roundService(answer, head)
  const request = await deliveryStep("check", known, () =>
    service.forge.readRequest(delivery.number, deps.signal),
  )
  assertOpenFeedback({ deps, checkpoint, request, service })
  if (request.head !== head) {
    assertDeliveredHead(checkpoint, request.head)
  }
  await assertPushable(deps, checkpoint, head)
  await deliveryStep("push", known, () =>
    pushCommit(
      deps.root,
      { url: service.pushUrl, commit: head, branch: delivery.branch, expected: request.head },
      deps.signal,
    ),
  )
  return service
}

export { checkBeforeGates, checkFeedbackBranch, pushAnswer, roundService }
