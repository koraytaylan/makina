/**
 * The people who follow a plan's work where they asked for it: the tracker item the plan was read
 * from. A role never learns where that is. It writes an update in its report, and the host alone
 * decides whether there is anyone to tell and tells them there, so one packet serves every tracker
 * and no role holds a token.
 */
import { stat } from "node:fs/promises"
import { errorMessage } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import { statSignature, unlessMissing } from "./fsPath.ts"
import { intakeDirectory, rememberPostedComment } from "./intakeRecord.ts"
import { type PlanItem, planItem } from "./intakeStatus.ts"
import { postedRoleText } from "./intakeText.ts"
import { type ResolvedTracker, resolveTracker, type ServiceInputs } from "./services.ts"
import type { TrackerTarget } from "./workSource.ts"

/** The longest update of a role the host keeps and tells. */
const MAX_UPDATE_CHARACTERS = 600
/** The longest task title an update names. */
const MAX_UPDATE_TITLE_CHARACTERS = 200

/**
 * Where a plan's followers are told something. `tell` never throws: a tracker that cannot be told,
 * and a comment's id that cannot be recorded, are logged and hold no run back.
 */
interface PlanFollowers {
  readonly tell: (text: string, signal?: AbortSignal) => Promise<void>
}

/** What finding a plan's followers reads: the settings of its source and the plan's slug. */
interface FollowerInputs extends ServiceInputs {
  readonly slug: string
  readonly log: (message: string) => void
}

/**
 * Keep the id of a comment posted on the plan's item in the item's intake record, so a later
 * reading of the item does not take the comment for a person's. A record that cannot be changed is
 * logged and never thrown.
 */
async function keepPostedId(
  inputs: FollowerInputs,
  target: TrackerTarget,
  item: PlanItem,
  id: string,
): Promise<void> {
  const { root, slug, log } = inputs
  try {
    await rememberPostedComment(root, target, item.key, id)
  } catch (error) {
    log(
      `plan ${slug}: the comment it posted on item ${item.key} could not be recorded: ${errorMessage(error)}`,
    )
  }
}

/**
 * One run's tracker and item. Request drafts use the same item without ever asking for
 * credentials. A ready branch can be approved without changing intake, so reuse only
 * stable misses while the directory of atomically replaced records is unchanged.
 */
function planItemLookup(inputs: FollowerInputs) {
  const { root, config, slug } = inputs
  let tracker: ResolvedTracker | undefined
  let item: PlanItem | undefined
  let missingAt: string | undefined
  return async () => {
    if (config.source === undefined) {
      return
    }
    tracker ??= await resolveTracker(inputs, config.source)
    if (item === undefined) {
      const directory = await intakeDirectory(root, tracker.target)
      const info = await unlessMissing(stat(directory, { bigint: true }))
      if (info === undefined) {
        return
      }
      const signature = statSignature(info)
      if (signature === missingAt) {
        return
      }
      item = await planItem(root, tracker.target, slug, () => {
        missingAt = signature
      })
      if (item === undefined) {
        return
      }
    }
    return { item, tracker }
  }
}

/**
 * The followers of the plan `slug`: the item the configured source's intake read it from, or
 * undefined when the plan came from no tracker item. Intake gives the identity, and the planning
 * record confirms a pending approval. A record or a setting that cannot be read is logged, and the
 * plan then has no followers.
 */
async function planFollowers(
  inputs: FollowerInputs,
  lookup = planItemLookup(inputs),
): Promise<PlanFollowers | undefined> {
  const { slug, log } = inputs
  try {
    const found = await lookup()
    if (found === undefined) {
      return undefined
    }
    const { item, tracker } = found
    const { target } = tracker
    const source = await tracker.connect()
    const told = { key: item.key, title: item.title, body: "", url: item.url }
    return {
      tell: async (text, signal) => {
        let id: string | undefined
        try {
          id = await source.comment(told, text, signal)
        } catch (error) {
          log(
            `plan ${slug}: ${source.name} item ${item.key} was not told of its progress: ${errorMessage(error)}`,
          )
          return
        }
        if (id !== undefined) {
          await keepPostedId(inputs, target, item, id)
        }
      },
    }
  } catch (error) {
    log(`plan ${slug}: its tracker item cannot be told of its progress: ${errorMessage(error)}`)
    return undefined
  }
}

/** Use one lookup and one successful connection for the run, including its delivery. */
function runTracker(inputs: FollowerInputs) {
  const lookup = planItemLookup(inputs)
  let followers: PlanFollowers | undefined
  return {
    item: async () => (await lookup())?.item,
    followers: async () => {
      followers ??= await planFollowers(inputs, lookup)
      return followers
    },
  }
}

type RunTracker = ReturnType<typeof runTracker>

/** A task that landed, as its plan's followers are told of it. */
interface LandedTask {
  readonly slug: string
  /** The task's title in the approved plan. */
  readonly title: string
  /** How many of the plan's tasks are done, this one included, and how many it has. */
  readonly done: number
  readonly total: number
  /** The implementer's own update, when its report held one. */
  readonly update?: string | undefined
}

/**
 * What followers are told of a landed task: the plan, how far it is, the task's title and that the
 * host verified it, then the implementer's own note. Both are a role's words posted on a tracker,
 * which need not be where the plan's branch is published, so both take the form a role's words are
 * posted in: a path of the machine is replaced, also where a title names a route.
 */
function taskLandedText(root: string, task: LandedTask): string {
  const title = postedRoleText(root, printableStart(task.title, MAX_UPDATE_TITLE_CHARACTERS))
  const lead = `A task of plan ${task.slug} is done (${task.done} of ${task.total}): ${title}`
  const verified = "It passed its checks and an independent review."
  if (task.update === undefined) {
    return `${lead}\n\n${verified}`
  }
  return `${lead}\n\n${verified} Its implementer's note: ${postedRoleText(root, task.update)}`
}

/** What followers are told once a plan's request is open: where it is and when the plan lands. */
function planDeliveredText(delivered: {
  readonly slug: string
  /** The forge's word for a request: a pull request or a merge request. */
  readonly noun: string
  readonly url: string
  readonly baseBranch: string
}): string {
  return `Plan ${delivered.slug} is delivered as the ${delivered.noun} ${delivered.url}. It lands on ${delivered.baseBranch} when that request is merged.`
}

export type { FollowerInputs, LandedTask, PlanFollowers, RunTracker }
export { MAX_UPDATE_CHARACTERS, planDeliveredText, planFollowers, runTracker, taskLandedText }
