/**
 * The questions `/makina-init` asks, host-neutral: where work comes from and how its service is
 * reached, how a finished plan is delivered, the land strategy, the concurrency and the plan guide.
 * A host passes the port its dialogs answer through (the one planning decisions use), so the same
 * flow runs wherever a dialog can ask. Each question is asked alone, an option or a typed
 * answer comes back, and a typed answer that cannot be a setting is asked again with the reason. A
 * folder whose settings are already made offers them as the default of every question and first asks
 * which part to change, so a rerun keeps what is not changed. When the answers are in, they are
 * checked against the services they name. The answers are returned for the settings writer; nothing
 * is written here.
 */
import type { InitAnswers } from "./initAnswers.ts"
import { isConfigured } from "./initCurrent.ts"
import {
  askVariable,
  currentFor,
  type InitAsk,
  type InitWizardContext,
  pickChoice,
  pickValid,
  plain,
  type Session,
  wholeNumber,
} from "./initWizardAsk.ts"
import { askAzureDelivery } from "./initWizardAzure.ts"
import {
  askAfterFailedCheck,
  askWhatToChange,
  CHANGE_CHOICES,
  describe,
  keepSettings,
  keptAfterAsking,
  keptBeforeAsking,
} from "./initWizardRerun.ts"
import { TOKEN_SUGGESTIONS, tokenQuestion, tokenSourceChoices } from "./initWizardServices.ts"
import { askServer, askSource } from "./initWizardSource.ts"
import { findSequentially } from "./sequential.ts"
import { FORGE_KINDS, type ForgeKind } from "./types.ts"

/** How often a failed check lets a person change the answers before the wizard stops offering it. */
const MAX_CHECK_ROUNDS = 3

/** The forge a request is opened on, from the answer's value. */
function forgeOf(value: string): ForgeKind | undefined {
  return FORGE_KINDS.find((forge) => forge === value)
}

/** Whether the request is opened as a draft; false when the question is dismissed. */
async function askDraft(session: Session): Promise<boolean> {
  const draft = await pickChoice(session, {
    header: "Draft",
    question: "How should the request be opened?",
    choices: [
      { label: "Ready for review", value: "false" },
      { label: "As a draft", value: "true" },
    ],
    current: currentFor(session, "draft"),
  })
  if (draft === undefined) {
    return false
  }
  session.draft.draft = draft.value
  return true
}

/** The delivery choice the settings state: the forge of a request, or a local landing; undefined for a folder with no settings. */
function currentDelivery(session: Session): string | undefined {
  const { current } = session.context
  if (current === undefined) {
    return undefined
  }
  if (current.delivery === "pull_request") {
    // A delivery that names no forge goes to the one the remote's host names.
    return current.forge ?? session.context.remoteForge
  }
  return "local"
}

/** How a finished plan leaves the machine. */
async function askDelivery(session: Session): Promise<boolean> {
  const delivery = await pickChoice(session, {
    header: "Delivery",
    question: "How should a finished plan be delivered?",
    choices: [
      { label: "Land it on the base branch here", value: "local" },
      { label: "Open a pull request on GitHub", value: "github" },
      { label: "Open a merge request on GitLab", value: "gitlab" },
      { label: "Open a pull request on Azure DevOps", value: "azure" },
    ],
    current: currentDelivery(session),
  })
  if (delivery === undefined) {
    return false
  }
  const forge = forgeOf(delivery.value)
  if (forge === undefined) {
    session.draft.delivery = "local"
    return true
  }
  session.draft.delivery = "pull_request"
  session.draft.forge = forge
  if (session.draft.source !== forge) {
    if (
      (forge === "github" || forge === "gitlab") &&
      !(await askServer(session, forge, "forge-api-url"))
    ) {
      return false
    }
    const token = await askVariable(
      session,
      {
        header: "Token",
        question: tokenQuestion(forge),
        current: currentFor(session, "forge-token-env"),
      },
      TOKEN_SUGGESTIONS[forge],
      tokenSourceChoices(forge),
    )
    if (token === undefined) {
      return false
    }
    session.draft["forge-token-env"] = token
  }
  if (forge === "azure" && !(await askAzureDelivery(session))) {
    return false
  }
  return askDraft(session)
}

/** The land strategy, asked only for a local landing. */
async function askLandStrategy(session: Session): Promise<boolean> {
  if (session.draft.delivery !== "local") {
    return true
  }
  const land = await pickChoice(session, {
    header: "Landing",
    question: "How should finished work land on the base branch?",
    choices: [
      { label: "As one squashed commit", value: "squash" },
      { label: "As a merge commit", value: "merge" },
    ],
    current: currentFor(session, "land-strategy"),
  })
  if (land === undefined) {
    return false
  }
  session.draft["land-strategy"] = land.value
  return true
}

/** How many tasks may run at once. */
async function askConcurrency(session: Session): Promise<boolean> {
  const concurrency = await pickValid(
    session,
    {
      header: "Concurrency",
      question: "How many tasks may run at once? Another number goes under Other.",
      choices: [plain("1"), plain("2"), plain("4")],
      current: currentFor(session, "concurrency"),
    },
    wholeNumber,
  )
  if (concurrency === undefined) {
    return false
  }
  session.draft.concurrency = concurrency
  return true
}

/** Whether to add the plan authoring guide, asked only for plans kept in the repository. */
async function askGuide(session: Session): Promise<boolean> {
  if (session.draft.source !== "plans" || session.context.guideExists === true) {
    return true
  }
  const guide = await pickChoice(session, {
    header: "Guide",
    question: "Add the plan authoring guide to the repository?",
    choices: [
      { label: "Yes, as docs/plans/README.md in one commit", value: "yes" },
      { label: "No, commit nothing", value: "no" },
    ],
    current: currentFor(session, "guide"),
  })
  if (guide === undefined) {
    return false
  }
  session.draft.guide = guide.value
  return true
}

/** The questions that make up each change a rerun can ask for. */
const CHANGE_STEPS: Readonly<Record<string, readonly ((session: Session) => Promise<boolean>)[]>> =
  {
    all: [askSource, askDelivery, askLandStrategy, askConcurrency, askGuide],
    [CHANGE_CHOICES.none]: [],
    [CHANGE_CHOICES.source]: [askSource, askGuide],
    [CHANGE_CHOICES.delivery]: [askDelivery, askLandStrategy],
    [CHANGE_CHOICES.other]: [askLandStrategy, askConcurrency],
  }

/**
 * Asks the questions of `/makina-init`, in order, and returns the answers for the settings writer;
 * undefined when any question is dismissed or a typed answer cannot be
 * accepted, in which case nothing was written. A folder with settings is first asked which part to
 * change, and keeps the rest. A failed check lets a person change the answers, which are then the
 * defaults, save them anyway, or cancel; once the rounds of changes are spent, only the last two.
 */
async function runWizardRound(
  ask: InitAsk,
  signal: AbortSignal,
  context: InitWizardContext,
  state: { readonly round: number; readonly baseline: InitAnswers | undefined },
): Promise<InitAnswers | undefined> {
  const { current } = context
  const session: Session = { ask, signal, context, draft: {} }
  let change = "all"
  if (current !== undefined && isConfigured(current)) {
    const asked = await askWhatToChange(session, current)
    if (asked === undefined) {
      return undefined
    }
    change = asked
    keepSettings(session, keptBeforeAsking(current, change))
  }
  const stopped = await findSequentially(CHANGE_STEPS[change] ?? [], async (step) => {
    if (await step(session)) {
      return
    }
    return true
  })
  if (stopped !== undefined) {
    return undefined
  }
  if (current !== undefined && change !== "all") {
    keepSettings(session, keptAfterAsking(session, current, change, state.baseline))
  }
  if (change !== CHANGE_CHOICES.none) {
    const confirmed = await pickChoice(session, {
      header: "Confirm",
      question: `Write these settings to .makina/factory.toml? ${describe(session.draft)}.`,
      choices: [
        { label: "Write them", value: "yes" },
        { label: "Cancel, change nothing", value: "no" },
      ],
    })
    if (confirmed?.value !== "yes") {
      return undefined
    }
  }
  return checkedAnswers(session, state)
}

function runInitWizard(
  ask: InitAsk,
  signal: AbortSignal,
  context: InitWizardContext = {},
  round = 0,
): Promise<InitAnswers | undefined> {
  return runWizardRound(ask, signal, context, { round, baseline: context.current })
}

/** The draft, checked when the host can: a failed check is put to the person, who may change the answers and be asked again. */
async function checkedAnswers(
  session: Session,
  state: { readonly round: number; readonly baseline: InitAnswers | undefined },
): Promise<InitAnswers | undefined> {
  const { draft, context } = session
  if (context.check === undefined) {
    return draft
  }
  const check = await context.check(draft)
  if (check.ok) {
    return draft
  }
  const decision = await askAfterFailedCheck(session, check, state.round < MAX_CHECK_ROUNDS)
  if (decision === "save") {
    return draft
  }
  if (decision === "change") {
    return runWizardRound(
      session.ask,
      session.signal,
      { ...context, current: draft },
      { round: state.round + 1, baseline: state.baseline },
    )
  }
  return undefined
}

export { runInitWizard }
