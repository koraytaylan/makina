/**
 * The questions of the `/makina-init` wizard that only Azure DevOps has: where its collection, project
 * and repository are, which a remote on dev.azure.com already names, and whose pull request comments
 * are read as review feedback, which Azure DevOps cannot say for itself.
 */
import {
  address,
  askText,
  currentFor,
  notBlank,
  pickChoice,
  pickValid,
  plain,
  type Session,
} from "./initWizardAsk.ts"

/** The text a choice stands for when nobody is named as a reviewer yet. */
const NO_REVIEWERS = ""

/** The option that asks for names, which only a typed answer gives. */
const NAME_REVIEWERS_LABEL = "Name them (type their sign-in names under Other)"

/** Where the hosted service and a server a company hosts keep a collection, as examples of its address. */
const COLLECTION_EXAMPLES = {
  hosted: "https://dev.azure.com/your-organization",
  own: "https://azure.your-company.example/tfs/your-collection",
} as const

/** The host the hosted service keeps a collection on. */
const HOSTED_COLLECTION_HOST = "dev.azure.com"

/** The chip of each name's question. */
const AZURE_NAME_HEADERS = { project: "Project", repository: "Repository" } as const

/** A project or repository name: one name, which is a single path segment and so holds no slash. */
function oneName(value: string): string | undefined {
  const blank = notBlank(value)
  if (blank !== undefined) {
    return blank
  }
  if (value.includes("/") || value.trim() !== value) {
    return "A name takes no slash and no surrounding spaces"
  }
  return undefined
}

/** The name of the project or repository, typed. */
function askAzureName(
  session: Session,
  setting: "project" | "repository",
  example: string,
): Promise<string | undefined> {
  return askText(
    session,
    {
      header: AZURE_NAME_HEADERS[setting],
      question: `What is the name of your Azure DevOps ${setting}?`,
      example,
      current: currentFor(session, setting),
    },
    oneName,
  )
}

/** Which Azure DevOps the settings reach: the hosted service unless the collection is another address. */
function currentAzureServer(session: Session): string | undefined {
  const { current } = session.context
  if (current === undefined || (current.source !== "azure" && current.forge !== "azure")) {
    return undefined
  }
  const collection = current["api-url"]
  if (collection === undefined || URL.parse(collection)?.hostname === HOSTED_COLLECTION_HOST) {
    return "hosted"
  }
  return "own"
}

/**
 * Where the work items, and for a delivery the repository, are: nothing is asked of a hosted service
 * whose remote names it. A server a company hosts, or a remote elsewhere, gets the collection's
 * address and the project, and the repository when `repository` says a request goes there.
 * @returns false when a question was dismissed.
 */
async function askAzureLocation(session: Session, repository: boolean): Promise<boolean> {
  const server = await pickChoice(session, {
    header: "Server",
    question: "Which Azure DevOps do you use?",
    choices: [
      { label: "dev.azure.com (the hosted service)", value: "hosted" },
      { label: "An Azure DevOps Server my company hosts", value: "own" },
    ],
    current: currentAzureServer(session),
  })
  if (server === undefined) {
    return false
  }
  let kind: keyof typeof COLLECTION_EXAMPLES = "own"
  if (server.value === "hosted") {
    kind = "hosted"
  }
  if (kind === "hosted" && session.context.remoteForge === "azure") {
    return true
  }
  const collection = await askText(
    session,
    {
      header: "Collection",
      question: "What is the address of your collection?",
      example: COLLECTION_EXAMPLES[kind],
      current: currentFor(session, "api-url"),
    },
    address,
  )
  if (collection === undefined) {
    return false
  }
  session.draft["api-url"] = collection
  const project = await askAzureName(session, "project", "your-project")
  if (project === undefined) {
    return false
  }
  session.draft.project = project
  if (!repository) {
    return true
  }
  return askAzureRepository(session)
}

/** The repository a request is opened on, typed. */
async function askAzureRepository(session: Session): Promise<boolean> {
  const repository = await askAzureName(session, "repository", "your-repository")
  if (repository === undefined) {
    return false
  }
  session.draft.repository = repository
  return true
}

/** Whose pull request comments are review feedback, as sign-in names; nobody is trusted unless named. */
async function askReviewers(session: Session): Promise<boolean> {
  const reviewers = await pickValid(
    session,
    {
      header: "Reviewers",
      current: currentFor(session, "reviewers"),
      question:
        "Azure DevOps cannot say who may review, so name the sign-in names whose pull request comments makina reads as feedback. Several, comma-separated, go under Other.",
      choices: [
        { label: "Nobody yet, I will add them later", value: NO_REVIEWERS },
        plain(NAME_REVIEWERS_LABEL),
      ],
    },
    (value) => {
      if (value === NAME_REVIEWERS_LABEL) {
        return "Type the sign-in names under Other"
      }
    },
  )
  if (reviewers === undefined) {
    return false
  }
  if (reviewers !== NO_REVIEWERS) {
    session.draft.reviewers = reviewers
  }
  return true
}

/**
 * The questions of a delivery to Azure DevOps beyond its token: where the repository is, unless the
 * source already asked for the collection, a hosted remote names it or a GitHub or GitLab source's own
 * answers would be taken for it, and who reviews.
 */
async function askAzureDelivery(session: Session): Promise<boolean> {
  const { source } = session.draft
  if (source === "github" || source === "gitlab") {
    // Their own address and project answers are the source's, so the remote names the location.
    return askReviewers(session)
  }
  if (source !== "azure") {
    if (!(await askAzureLocation(session, true))) {
      return false
    }
  } else if (session.draft["api-url"] !== undefined && !(await askAzureRepository(session))) {
    return false
  }
  return askReviewers(session)
}

export { askAzureDelivery, askAzureLocation }
