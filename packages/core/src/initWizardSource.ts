/**
 * The questions of the `/makina-init` wizard about where work comes from: plans kept in the
 * repository, or the issues of GitHub and GitLab, the work items of Azure DevOps or the issues of Jira
 * with the service they are read from, and who approves the work an item was read into.
 */

import {
  address,
  askText,
  askVariable,
  currentFor,
  notBlank,
  pickChoice,
  pickValid,
  plain,
  type Session,
} from "./initWizardAsk.ts"
import { askAzureLocation } from "./initWizardAzure.ts"
import { askJira } from "./initWizardJira.ts"
import {
  SERVICE_NAMES,
  TOKEN_SUGGESTIONS,
  tokenQuestion,
  tokenSourceChoices,
} from "./initWizardServices.ts"

/** Where a server a company hosts serves its API. */
const API_PATHS = { github: "api/v3", gitlab: "api/v4" } as const

/** Which server the settings reach: the hosted one unless an address is set; undefined when that section does not match. */
function currentServer(
  session: Session,
  service: "github" | "gitlab",
  key: "api-url" | "forge-api-url",
): string | undefined {
  const { current } = session.context
  let expected: string | undefined
  if (key === "api-url") {
    expected = current?.source
  } else {
    expected = current?.forge
  }
  if (current === undefined || expected !== service) {
    return undefined
  }
  if (current[key] === undefined) {
    return "hosted"
  }
  return "own"
}

/** Whether the service is the hosted one or a server the person's company runs, and then its API's address. */
async function askServer(
  session: Session,
  service: "github" | "gitlab",
  key: "api-url" | "forge-api-url" = "api-url",
): Promise<boolean> {
  const name = SERVICE_NAMES[service]
  const server = await pickChoice(session, {
    header: "Server",
    question: `Which ${name} do you use?`,
    choices: [
      { label: `${service}.com (the hosted service)`, value: "hosted" },
      { label: `A ${name} server my company hosts`, value: "own" },
    ],
    current: currentServer(session, service, key),
  })
  if (server === undefined) {
    return false
  }
  if (server.value === "hosted") {
    return true
  }
  const url = await askText(
    session,
    {
      header: "API address",
      question: "What is the address of its API?",
      example: `https://${service}.example.com/${API_PATHS[service]}`,
      current: currentFor(session, key),
    },
    address,
  )
  if (url === undefined) {
    return false
  }
  session.draft[key] = url
  return true
}

/** The questions of a GitHub or GitLab source. */
async function askIssueSource(session: Session, service: "github" | "gitlab"): Promise<boolean> {
  if (!(await askServer(session, service))) {
    return false
  }
  const token = await askVariable(
    session,
    {
      header: "Token",
      question: tokenQuestion(service),
      current: currentFor(session, "token-env"),
    },
    TOKEN_SUGGESTIONS[service],
    tokenSourceChoices(service),
  )
  if (token === undefined) {
    return false
  }
  session.draft["token-env"] = token
  const labels = await pickValid(
    session,
    {
      header: "Issues",
      question: `Which label marks the ${SERVICE_NAMES[service]} issues makina takes? Several, comma-separated, go under Other.`,
      choices: [plain("makina"), plain("ready-for-makina")],
      current: currentFor(session, "labels"),
    },
    notBlank,
  )
  if (labels === undefined) {
    return false
  }
  session.draft.labels = labels
  return true
}

/** The questions of an Azure Boards source: where the project is, the token and the tag that marks work items. */
async function askAzureSource(session: Session): Promise<boolean> {
  if (!(await askAzureLocation(session, false))) {
    return false
  }
  const token = await askVariable(
    session,
    {
      header: "Token",
      question: tokenQuestion("azure"),
      current: currentFor(session, "token-env"),
    },
    TOKEN_SUGGESTIONS.azure,
    tokenSourceChoices("azure"),
  )
  if (token === undefined) {
    return false
  }
  session.draft["token-env"] = token
  const tags = await pickValid(
    session,
    {
      header: "Work items",
      question:
        "Which tag marks the Azure Boards work items makina takes? Several, comma-separated, go under Other.",
      choices: [plain("makina"), plain("ready-for-makina")],
      current: currentFor(session, "labels"),
    },
    notBlank,
  )
  if (tags === undefined) {
    return false
  }
  session.draft.labels = tags
  return true
}

/** Who approves the work an item was read into, before it starts. */
async function askApproval(session: Session): Promise<boolean> {
  const approve = await pickChoice(session, {
    header: "Approval",
    question: "Who approves the work read from an item before it starts?",
    choices: [
      { label: "A person, with /makina-approve", value: "manual" },
      { label: "No one: work starts once an item is read", value: "automatic" },
    ],
    current: currentFor(session, "approve"),
  })
  if (approve === undefined) {
    return false
  }
  session.draft.approve = approve.value
  return true
}

/** The first question's answer for the source the settings name: the two trackers it has no room for share one. */
function currentSourceChoice(session: Session): string | undefined {
  const source = session.context.current?.source
  if (source === "jira" || source === "azure") {
    return OTHER_TRACKERS
  }
  return source
}

/** The answer of the first question that leads to the second, which names the tracker. */
const OTHER_TRACKERS = "other"

/** Which of the trackers that a first question has no room for the work comes from; undefined when dismissed. */
async function askOtherTracker(session: Session): Promise<string | undefined> {
  const tracker = await pickChoice(session, {
    header: "Tracker",
    question: "Which tracker does makina take its work from?",
    choices: [
      { label: "Jira issues", value: "jira" },
      { label: "Azure Boards work items", value: "azure" },
    ],
    current: session.context.current?.source,
  })
  return tracker?.value
}

/** Where the work comes from, and the service it is read from. */
async function askSource(session: Session): Promise<boolean> {
  const first = await pickChoice(session, {
    header: "Source",
    question: "Where does makina take its work from?",
    choices: [
      { label: "Plans written in this repository", value: "plans" },
      { label: "GitHub issues", value: "github" },
      { label: "GitLab issues", value: "gitlab" },
      { label: "Jira issues or Azure Boards work items", value: OTHER_TRACKERS },
    ],
    current: currentSourceChoice(session),
  })
  if (first === undefined) {
    return false
  }
  let source: string | undefined = first.value
  if (first.value === OTHER_TRACKERS) {
    source = await askOtherTracker(session)
  }
  if (source === undefined) {
    return false
  }
  session.draft.source = source
  if (source === "github" || source === "gitlab") {
    return (await askIssueSource(session, source)) && (await askApproval(session))
  }
  if (source === "azure") {
    return (await askAzureSource(session)) && (await askApproval(session))
  }
  if (source === "jira") {
    return (await askJira(session)) && (await askApproval(session))
  }
  return true
}

export { askServer, askSource }
