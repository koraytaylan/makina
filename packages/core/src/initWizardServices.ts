/**
 * What the questions of the `/makina-init` wizard share about the services work comes from and is
 * delivered to: how each is named, the variables a token is conventionally in, and the question that
 * asks for a token variable's name, with the places a token is read from instead.
 */
import { GH_LOGIN_ANSWER, KEYCHAIN_ANSWER } from "./initAnswers.ts"
import type { Choice } from "./initWizardAsk.ts"

/** Conventional names for a service's token variable, one a person is likely to have. */
const TOKEN_SUGGESTIONS = {
  github: ["GITHUB_TOKEN", "MAKINA_GITHUB_TOKEN"],
  gitlab: ["GITLAB_TOKEN", "MAKINA_GITLAB_TOKEN"],
  azure: ["AZURE_DEVOPS_TOKEN", "MAKINA_AZURE_DEVOPS_TOKEN"],
  jira: ["JIRA_API_TOKEN", "JIRA_TOKEN"],
} as const

/** A service's name as a person says it. */
const SERVICE_NAMES = {
  github: "GitHub",
  gitlab: "GitLab",
  azure: "Azure DevOps",
  jira: "Jira",
} as const

/**
 * The question that asks for the name of the variable a service's personal access token is in. The
 * token itself is never asked for or saved: it is read from that variable, which the shell that starts
 * the host exports, and the check at the end of the setup says whether it is set and accepted. GitHub's
 * question also offers the login of the `gh` command line, and every question the system keychain, which
 * need no variable.
 */
function tokenQuestion(service: keyof typeof SERVICE_NAMES): string {
  const question = `Which environment variable holds your ${SERVICE_NAMES[service]} personal access token (PAT)? Only the variable's name is saved, never the token: export the token under that name where the host starts.`
  const keychain =
    "Or choose the system keychain: setup asks for the token in a secure prompt of your system, never in this chat."
  if (service === "github") {
    return `${question} Or choose the gh command line, whose login is read each time. ${keychain}`
  }
  return `${question} ${keychain}`
}

/** The option that signs in with the `gh` login in place of a token variable. */
const GH_LOGIN_CHOICE: Choice = {
  label: "Sign in with the gh command line (no token variable)",
  value: GH_LOGIN_ANSWER,
}

/** The option that keeps the token in the system keychain, asked for in the system's own hidden-input prompt at the check. */
const KEYCHAIN_CHOICE: Choice = {
  label: "Use the system keychain (asked for in a secure prompt)",
  value: KEYCHAIN_ANSWER,
}

/** The options beside a variable's name for a service's token: GitHub also signs in with `gh`; each has the keychain. */
function tokenSourceChoices(service: string): readonly Choice[] {
  if (service === "github") {
    return [GH_LOGIN_CHOICE, KEYCHAIN_CHOICE]
  }
  return [KEYCHAIN_CHOICE]
}

export { SERVICE_NAMES, TOKEN_SUGGESTIONS, tokenQuestion, tokenSourceChoices }
