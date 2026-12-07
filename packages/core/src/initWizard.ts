/**
 * The questions `/makina-init` asks, host-neutral: where work comes from and how its service is
 * reached, how a finished plan is delivered, the land strategy, the concurrency, the plan guide and
 * the role models. A host passes the port its dialogs answer through (the one planning decisions use),
 * so the same flow runs wherever a dialog can ask. Each question is asked alone, an option or a typed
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
  pick,
  pickValid,
  plain,
  type Session,
  tokenSourceChoices,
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
import { TOKEN_SUGGESTIONS, tokenQuestion } from "./initWizardServices.ts"
import { askSource } from "./initWizardSource.ts"
import { findSequentially } from "./sequential.ts"
import { FORGE_KINDS, type ForgeKind } from "./types.ts"

/** The most role models offered beside inheriting: a dialog holds four options. */
const MAX_ROLE_MODEL_OPTIONS = 3

/** How often a failed check lets a person change the answers before the wizard stops offering it. */
const MAX_CHECK_ROUNDS = 3

/** The roles whose model a person may set. */
const ROLES = ["architect", "developer", "reviewer"] as const

/** The forge a request is opened on, from the answer's value. */
function forgeOf(value: string): ForgeKind | undefined {
  return FORGE_KINDS.find((forge) => forge === value)
}

/** Whether the request is opened as a draft; false when the question is dismissed. */
async function askDraft(session: Session): Promise<boolean> {
  const draft = await pick(session, {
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
    return current.forge
  }
  return "local"
}

/** How a finished plan leaves the machine. */
async function askDelivery(session: Session): Promise<boolean> {
  const delivery = await pick(session, {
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
  const land = await pick(session, {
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
  const guide = await pick(session, {
    header: "Guide",
    question: "Add the plan authoring guide to the repository?",
    choices: [
      { label: "Yes, as docs/plans/README.md in one commit", value: "yes" },
      { label: "No, commit nothing", value: "no" },
    ],
  })
  if (guide === undefined) {
    return false
  }
  session.draft.guide = guide.value
  return true
}

/** The model of each role, when the host offers models to choose from. */
async function askRoleModels(session: Session): Promise<boolean> {
  const models = session.context.roleModels
  if (models === undefined || models.length === 0) {
    return true
  }
  const offered = models.slice(0, MAX_ROLE_MODEL_OPTIONS).map(plain)
  const stopped = await findSequentially(ROLES, async (role) => {
    const model = await pick(session, {
      header: role,
      question: `Which model should the ${role} role use? Any other model goes under Other.`,
      choices: [{ label: "The main chat's model", value: "inherit" }, ...offered],
      current: currentFor(session, `${role}-model`),
    })
    if (model === undefined) {
      return true
    }
    if (model.value !== "inherit") {
      session.draft[`${role}-model`] = model.value
    }
  })
  return stopped === undefined
}

/** The questions that make up each change a rerun can ask for. */
const CHANGE_STEPS: Readonly<Record<string, readonly ((session: Session) => Promise<boolean>)[]>> =
  {
    all: [askSource, askDelivery, askLandStrategy, askConcurrency, askGuide, askRoleModels],
    [CHANGE_CHOICES.none]: [],
    [CHANGE_CHOICES.source]: [askSource],
    [CHANGE_CHOICES.delivery]: [askDelivery, askLandStrategy],
    [CHANGE_CHOICES.other]: [askLandStrategy, askConcurrency, askRoleModels],
  }

/**
 * Asks the questions of `/makina-init`, in order, and returns the answers for the settings writer;
 * undefined when any question is dismissed or a typed answer cannot be
 * accepted, in which case nothing was written. A folder with settings is first asked which part to
 * change, and keeps the rest. A failed check lets a person change the answers, which are then the
 * defaults, save them anyway, or cancel.
 */
async function runInitWizard(
  ask: InitAsk,
  signal: AbortSignal,
  context: InitWizardContext = {},
  round = 0,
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
    keepSettings(session, keptAfterAsking(session, current, change))
  }
  if (change !== CHANGE_CHOICES.none) {
    const confirmed = await pick(session, {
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
  return checkedAnswers(session, round)
}

/** The draft, checked when the host can: a failed check is put to the person, who may change the answers and be asked again. */
async function checkedAnswers(session: Session, round: number): Promise<InitAnswers | undefined> {
  const { draft, context } = session
  if (context.check === undefined) {
    return draft
  }
  const check = await context.check(draft)
  if (check.ok || round >= MAX_CHECK_ROUNDS) {
    return draft
  }
  const decision = await askAfterFailedCheck(session, check)
  if (decision === "save") {
    return draft
  }
  if (decision === "change") {
    return runInitWizard(session.ask, session.signal, { ...context, current: draft }, round + 1)
  }
  return undefined
}

export { runInitWizard }
