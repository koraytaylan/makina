/** The questions of the `/makina-init` wizard that only a Jira source has: the product, the site, the account and the query. */

import {
  address,
  askText,
  askVariable,
  currentFor,
  notBlank,
  pickChoice,
  type Session,
} from "./initWizardAsk.ts"
import { TOKEN_SUGGESTIONS, tokenQuestion, tokenSourceChoices } from "./initWizardServices.ts"

/** The Jira product the settings reach; a table that names none is Cloud's. */
function currentDeployment(session: Session): string | undefined {
  const { current } = session.context
  if (current === undefined || current.source !== session.draft.source) {
    return undefined
  }
  return current.deployment ?? "cloud"
}

/** The question of the Jira token's variable, or the keychain; false once dismissed. */
async function askJiraToken(session: Session): Promise<boolean> {
  const token = await askVariable(
    session,
    { header: "Token", question: tokenQuestion("jira"), current: currentFor(session, "token-env") },
    TOKEN_SUGGESTIONS.jira,
    tokenSourceChoices("jira"),
  )
  if (token === undefined) {
    return false
  }
  session.draft["token-env"] = token
  return true
}

/** The questions of a Jira source. */
async function askJira(session: Session): Promise<boolean> {
  const deployment = await pickChoice(session, {
    header: "Jira",
    question: "Which Jira do you use?",
    choices: [
      { label: "Jira Cloud", value: "cloud" },
      { label: "Jira Data Center, which my company hosts", value: "datacenter" },
    ],
    current: currentDeployment(session),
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
      current: currentFor(session, "site"),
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
      {
        header: "Email",
        question: "Which environment variable holds your Jira account's email address?",
        current: currentFor(session, "email-env"),
      },
      ["JIRA_EMAIL", "ATLASSIAN_EMAIL"],
    )
    if (email === undefined) {
      return false
    }
    session.draft["email-env"] = email
  }
  if (!(await askJiraToken(session))) {
    return false
  }
  const query = await askText(
    session,
    {
      header: "Issues",
      question: "Which Jira query selects the issues makina takes?",
      example: 'project = ABC AND labels = "makina"',
      current: currentFor(session, "jql"),
    },
    notBlank,
  )
  if (query === undefined) {
    return false
  }
  session.draft.jql = query
  return true
}

export { askJira }
