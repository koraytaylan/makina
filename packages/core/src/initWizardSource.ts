/**
 * The questions of the `/makina-init` wizard about where work comes from: plans kept in the
 * repository, or the issues of GitHub and GitLab, the work items of Azure DevOps or the issues of Jira
 * with the service they are read from, and who approves what an item was planned into.
 */

import {
  address,
  askText,
  askVariable,
  notBlank,
  pick,
  pickValid,
  plain,
  type Session,
} from "./initWizardAsk.ts"
import { askAzureLocation } from "./initWizardAzure.ts"

/** Conventional names for a service's token variable, one a person is likely to have. */
const TOKEN_SUGGESTIONS = {
  github: ["GITHUB_TOKEN", "MAKINA_GITHUB_TOKEN"],
  gitlab: ["GITLAB_TOKEN", "MAKINA_GITLAB_TOKEN"],
  azure: ["AZURE_DEVOPS_TOKEN", "MAKINA_AZURE_DEVOPS_TOKEN"],
  jira: ["JIRA_API_TOKEN", "JIRA_TOKEN"],
} as const

/** Where a server a company hosts serves its API. */
const API_PATHS = { github: "api/v3", gitlab: "api/v4" } as const

/** A service's name as a person says it. */
const SERVICE_NAMES = {
  github: "GitHub",
  gitlab: "GitLab",
  azure: "Azure DevOps",
  jira: "Jira",
} as const

/** The question that asks for a token variable's name, which never asks for the token. */
function tokenQuestion(service: keyof typeof SERVICE_NAMES): string {
  return `Which environment variable holds your ${SERVICE_NAMES[service]} token? Only its name is saved, never the token.`
}

/** Whether the service is the hosted one or a server the person's company runs, and then its API's address. */
async function askServer(session: Session, service: "github" | "gitlab"): Promise<boolean> {
  const name = SERVICE_NAMES[service]
  const server = await pick(session, {
    header: "Server",
    question: `Which ${name} do you use?`,
    choices: [
      { label: `${service}.com (the hosted service)`, value: "hosted" },
      { label: `A ${name} server my company hosts`, value: "own" },
    ],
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
    },
    address,
  )
  if (url === undefined) {
    return false
  }
  session.draft["api-url"] = url
  return true
}

/** The questions of a GitHub or GitLab source. */
async function askIssueSource(session: Session, service: "github" | "gitlab"): Promise<boolean> {
  if (!(await askServer(session, service))) {
    return false
  }
  const token = await askVariable(
    session,
    "Token",
    tokenQuestion(service),
    TOKEN_SUGGESTIONS[service],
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
    },
    notBlank,
  )
  if (labels === undefined) {
    return false
  }
  session.draft.labels = labels
  return true
}

/** The questions of a Jira source. */
async function askJira(session: Session): Promise<boolean> {
  const deployment = await pick(session, {
    header: "Jira",
    question: "Which Jira do you use?",
    choices: [
      { label: "Jira Cloud", value: "cloud" },
      { label: "Jira Data Center, which my company hosts", value: "datacenter" },
    ],
  })
  if (deployment === undefined) {
    return false
  }
  session.draft.deployment = deployment.value
  const site = await askText(
    session,
    {
      header: "Site",
      question: "What is your Jira site's address?",
      example: "https://your-site.atlassian.net",
    },
    address,
  )
  if (site === undefined) {
    return false
  }
  session.draft.site = site
  if (deployment.value === "cloud") {
    const email = await askVariable(
      session,
      "Email",
      "Which environment variable holds your Jira account's email address?",
      ["JIRA_EMAIL", "ATLASSIAN_EMAIL"],
    )
    if (email === undefined) {
      return false
    }
    session.draft["email-env"] = email
  }
  const token = await askVariable(session, "Token", tokenQuestion("jira"), TOKEN_SUGGESTIONS.jira)
  if (token === undefined) {
    return false
  }
  session.draft["token-env"] = token
  const query = await askText(
    session,
    {
      header: "Issues",
      question: "Which Jira query selects the issues makina takes?",
      example: 'project = ABC AND labels = "makina"',
    },
    notBlank,
  )
  if (query === undefined) {
    return false
  }
  session.draft.jql = query
  return true
}

/** The questions of an Azure Boards source: where the project is, the token and the tag that marks work items. */
async function askAzureSource(session: Session): Promise<boolean> {
  if (!(await askAzureLocation(session, false))) {
    return false
  }
  const token = await askVariable(session, "Token", tokenQuestion("azure"), TOKEN_SUGGESTIONS.azure)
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
    },
    notBlank,
  )
  if (tags === undefined) {
    return false
  }
  session.draft.labels = tags
  return true
}

/** Who approves what an issue was planned into. */
async function askApproval(session: Session): Promise<boolean> {
  const approve = await pick(session, {
    header: "Approval",
    question: "Who approves the plans made from an issue before they are built?",
    choices: [
      { label: "A person, with /makina-approve", value: "manual" },
      { label: "Makina, once independent review passes", value: "automatic" },
    ],
  })
  if (approve === undefined) {
    return false
  }
  session.draft.approve = approve.value
  return true
}

/** The answer of the first question that leads to the second, which names the tracker. */
const OTHER_TRACKERS = "other"

/** Which of the trackers that a first question has no room for the work comes from; undefined when dismissed. */
async function askOtherTracker(session: Session): Promise<string | undefined> {
  const tracker = await pick(session, {
    header: "Tracker",
    question: "Which tracker does makina take its work from?",
    choices: [
      { label: "Jira issues", value: "jira" },
      { label: "Azure Boards work items", value: "azure" },
    ],
  })
  return tracker?.value
}

/** Where the work comes from, and the service it is read from. */
async function askSource(session: Session): Promise<boolean> {
  const first = await pick(session, {
    header: "Source",
    question: "Where does makina take its work from?",
    choices: [
      { label: "Plans written in this repository", value: "plans" },
      { label: "GitHub issues", value: "github" },
      { label: "GitLab issues", value: "gitlab" },
      { label: "Jira issues or Azure Boards work items", value: OTHER_TRACKERS },
    ],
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

export { askSource, SERVICE_NAMES, TOKEN_SUGGESTIONS, tokenQuestion }
