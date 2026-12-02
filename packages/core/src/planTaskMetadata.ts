import { isAbsolute } from "node:path"
import { workstreamNumberPattern } from "./patterns.ts"
import { orderedSteps, proseText } from "./planArchitecture.ts"
import { INTEGRATION_CHECKOUT_NAME } from "./planFrontmatter.ts"
import { normalizeTaskStatus } from "./planStatus.ts"
import { isTaskKind, TASK_STATUSES, type Task, type TaskStatus } from "./types.ts"

const MINIMUM_DONE_WHEN_LENGTH = 8
const INVARIANT_CITATION_PATTERN = /\[INV-\d+(?:, ?INV-\d+)*\]/gu
const DONE_WHEN_PATTERN = /^- \*\*Done when:\*\*(?<criterion>.+)$/gmu
type TaskMetadataFields = Pick<
  Task,
  "id" | "title" | "workstream" | "kind" | "dependsOn" | "gated" | "touches" | "status" | "mergedAs"
>

function validateTaskMetadata(
  meta: Record<string, unknown>,
  filenameId: string | undefined,
  where: (message: string) => string,
  authoring: boolean,
): { fields?: TaskMetadataFields; issues: string[] } {
  let id: string | undefined
  if (typeof meta.id === "string" && meta.id.trim() !== "") {
    ;({ id } = meta)
  } else {
    id = undefined
  }
  const status = normalizeTaskStatus(meta.status)
  const dependsOn = meta.depends_on ?? []
  const touches = meta.touches ?? []
  let mergedAs: string
  if (typeof meta.merged_as === "string") {
    mergedAs = meta.merged_as
  } else {
    mergedAs = ""
  }
  let kind: "task" | "chore" | undefined
  if (isTaskKind(meta.kind)) {
    ;({ kind } = meta)
  } else {
    kind = undefined
  }
  const issues = [
    ...metadataIdentityIssues({ meta, id, filenameId, where, authoring }),
    ...metadataStateIssues({ meta, status, dependsOn, touches, where }),
    ...mergedAsIssues(meta.merged_as, status, where),
  ]
  if (issues.length > 0 || id === undefined || kind === undefined) {
    return { issues }
  }
  return {
    fields: {
      id,
      title: meta.title as string,
      workstream: meta.workstream as string,
      kind,
      dependsOn: dependsOn as string[],
      gated: meta.gated as boolean,
      touches: touches as string[],
      status: status as TaskStatus,
      mergedAs,
    },
    issues,
  }
}

/**
 * Identity issues of one task packet. Authoring refuses the id reserved for the
 * integration checkout, so such a plan never reaches approval or any repository
 * change; structural loading keeps it readable so an older contract stays
 * repairable, and the factory still refuses to run it.
 */
function metadataIdentityIssues(options: {
  meta: Record<string, unknown>
  id: string | undefined
  /** The id the packet filename carries, `undefined` when the name is not packet-shaped. */
  filenameId: string | undefined
  where: (message: string) => string
  authoring: boolean
}): string[] {
  const { meta, id, filenameId, where, authoring } = options
  const issues: string[] = []
  if (meta.id === undefined || meta.id === null) {
    issues.push(where("frontmatter needs an id"))
  } else if (id === undefined) {
    issues.push(where("frontmatter id must be a non-empty string (quote numeric ids)"))
  } else if (filenameId !== undefined && id !== filenameId) {
    issues.push(where(`filename id '${filenameId}' does not match frontmatter id '${id}'`))
  }
  if (authoring && id === INTEGRATION_CHECKOUT_NAME) {
    issues.push(
      where(
        `task id '${INTEGRATION_CHECKOUT_NAME}' is reserved for the run's integration checkout; rename the task`,
      ),
    )
  }
  if (typeof meta.title !== "string" || meta.title.trim() === "") {
    issues.push(where("frontmatter needs a title"))
  }
  // A number is never padded back: the leading zeros the author meant are already lost.
  if (typeof meta.workstream === "number") {
    issues.push(
      where(
        'frontmatter workstream must be a quoted four-digit string such as "0100" (YAML read it as a number)',
      ),
    )
  } else if (
    typeof meta.workstream !== "string" ||
    !workstreamNumberPattern.test(meta.workstream)
  ) {
    issues.push(where('frontmatter needs a four-digit workstream string such as "0100"'))
  }
  if (!isTaskKind(meta.kind)) {
    issues.push(where("kind must be 'task' or 'chore'"))
  }
  return issues
}

function metadataStateIssues(options: {
  meta: Record<string, unknown>
  status: TaskStatus | undefined
  dependsOn: unknown
  touches: unknown
  where: (message: string) => string
}): string[] {
  const { meta, status, dependsOn, touches, where } = options
  const issues: string[] = []
  if (!status) {
    issues.push(where(`status must be one of ${TASK_STATUSES.join(", ")}`))
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((dependency) => typeof dependency !== "string")) {
    issues.push(where("depends_on must be a list of task ids"))
  }
  if (typeof meta.gated !== "boolean") {
    issues.push(where("gated must be a boolean"))
  }
  if (!Array.isArray(touches) || touches.some((touch) => !isRepositoryPath(touch))) {
    issues.push(where("touches must be a list of repository-relative paths"))
  }
  if (Array.isArray(dependsOn) && new Set(dependsOn).size !== dependsOn.length) {
    issues.push(where("depends_on contains duplicate task ids"))
  }
  return issues
}

/**
 * Validate the landing-commit record. YAML reads an unquoted all-digit or
 * exponent-like OID as a number, so a non-string value is refused rather than
 * coerced away; a bare `merged_as:` (null) still means "not landed".
 */
function mergedAsIssues(
  value: unknown,
  status: TaskStatus | undefined,
  where: (message: string) => string,
): string[] {
  if (value !== undefined && value !== null && typeof value !== "string") {
    return [where("merged_as must be a quoted string (landing commit OID)")]
  }
  if (status === "done" && (typeof value !== "string" || value.trim() === "")) {
    return [where("status 'done' requires merged_as to record the landing commit")]
  }
  return []
}

function isRepositoryPath(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !isAbsolute(value) &&
    !value.includes("\\") &&
    !value.split("/").includes("..")
  )
}

/**
 * Body issues of one task packet. A Steps section is required in every mode;
 * authoring also requires at least one numbered step in it, while structural
 * loading accepts an older approved packet whose Steps are bulleted so it
 * stays loadable and repairable.
 */
function validateTaskBody(
  body: string,
  where: (message: string) => string,
  authoring: boolean,
): { doneWhen: string; issues: string[] } {
  const issues: string[] = []
  const prose = proseText(body)
  const criteria = [...prose.matchAll(DONE_WHEN_PATTERN)].map((match) => match[1].trim())
  if (criteria.length === 0) {
    issues.push(where("missing a '- **Done when:**' criterion"))
  }
  if (criteria.length > 1) {
    issues.push(
      where("more than one '- **Done when:**' — a task is one independently failing proof"),
    )
  }
  const doneWhen = criteria[0] ?? ""
  const observable = doneWhen.replace(INVARIANT_CITATION_PATTERN, "").trim()
  if (doneWhen && observable.length < MINIMUM_DONE_WHEN_LENGTH) {
    issues.push(where("the Done when does not name an in-repo observation"))
  }
  const steps = orderedSteps(prose)
  if (steps.section === undefined || (authoring && steps.count === 0)) {
    issues.push(where("missing ordered '**Steps:**'"))
  }
  return { doneWhen, issues }
}

export { validateTaskBody, validateTaskMetadata }
