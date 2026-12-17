import {
  HTML_URL_KEY,
  PARENT_ISSUE_URL_KEY,
  REPOSITORY_URL_KEY,
  SUB_ISSUES_SUMMARY_KEY,
} from "../src/externalKeys.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const LABEL = "makina"
const API = "https://api.github.example.test/repos"
const HERE = `${API}/${REPOSITORY}`
const ELSEWHERE = `${API}/octo/gadgets`
/** The issue every reply here selects. */
const PARENT = 3
/** Its sub-issues. */
const FIRST = 4
const SECOND = 5
const PARENT_PATH = `/repos/${REPOSITORY}/issues/${PARENT}`
const SUB_ISSUES_PATH = `${PARENT_PATH}/sub_issues`

/** An issue as GitHub's listing writes it, in the repository at `repository`. */
function issue(number: number, repository: string = HERE): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    state: "open",
    [HTML_URL_KEY]: `https://github.example.test/issues/${number}`,
    labels: [{ name: LABEL }],
    assignees: [],
    milestone: null,
    url: `${repository}/issues/${number}`,
    [REPOSITORY_URL_KEY]: repository,
    [PARENT_ISSUE_URL_KEY]: null,
    [SUB_ISSUES_SUMMARY_KEY]: { total: 0, completed: 0 },
  }
}

/** The selected issue, counting `total` sub-issues. */
function parent(total = 1): Record<string, unknown> {
  return { ...issue(PARENT), [SUB_ISSUES_SUMMARY_KEY]: { total, completed: 0 } }
}

export {
  ELSEWHERE,
  FIRST,
  issue,
  LABEL,
  PARENT,
  PARENT_PATH,
  parent,
  REPOSITORY,
  SECOND,
  SUB_ISSUES_PATH,
  TOKEN,
}
