/** Shared types for the Makina factory. */

type TaskKind = (typeof TASK_KINDS)[number]

export type ImplementationRole = (typeof IMPLEMENTATION_ROLES)[number]

/** Every task packet kind; the single source for {@link TaskKind}. */
export const TASK_KINDS = ["task", "chore"] as const

/** Whether a frontmatter value is one of the {@link TASK_KINDS}. */
export function isTaskKind(value: unknown): value is TaskKind {
  return (TASK_KINDS as readonly unknown[]).includes(value)
}

/** Every task packet status, in lifecycle order; the single source for {@link TaskStatus}. */
export const TASK_STATUSES = ["todo", "in_progress", "in_review", "done", "failed"] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

/** How the model reaches plugin tools: the Code Mode wrapper, or a direct MCP call. */
export type ToolCalling = "code-mode" | "direct"

/** Every role that may own a task's implementation; the single source for {@link ImplementationRole}. */
export const IMPLEMENTATION_ROLES = ["developer", "architect"] as const

/** Whether a frontmatter value is one of the {@link IMPLEMENTATION_ROLES}. */
export function isImplementationRole(value: unknown): value is ImplementationRole {
  return (IMPLEMENTATION_ROLES as readonly unknown[]).includes(value)
}

/** Validated task packet whose execution status and landing revision are host-owned. */
export interface Task {
  /** Filename stem, e.g. `0101-add-add-function`. */
  file: string
  /** Frontmatter id, e.g. `add-add-function`. */
  id: string
  title: string
  workstream: string
  kind: TaskKind
  /** Implementation owner selected in the approved packet; omitted means developer. */
  role?: ImplementationRole
  /** Task IDs that must be done before this task can run. */
  dependsOn: string[]
  /**
   * Legacy field: excludes this task from automatic execution. Only older
   * approved records may set it; `gatedTaskIssue` rejects gated tasks in newly
   * authored plans.
   */
  gated: boolean
  /** Repository-relative mutation hints, not an edit permission boundary. */
  touches: string[]
  status: TaskStatus
  /** Task landing commit OID; empty until the host lands the task. */
  mergedAs: string
  /** Body text below the frontmatter. */
  body: string
  /** The single falsifiable Done when line, without the bullet. */
  doneWhen: string
  /** Lightweight commands approved with this packet and executed only by the host. */
  checks?: Gate[]
  /** Host-owned preparation rerun in this checkout before any named task proof. */
  setupChecks?: Gate[]
}

/** Every plan status; the single source for {@link PlanStatus}. */
export const PLAN_STATUSES = ["todo", "in_progress", "completed", "failed"] as const

/**
 * Plan-level status carried by the plan's frontmatter in `PLAN.md` / mirrored
 * in the plan's `STATUS.md` and the `docs/plans/STATUS.md` roll-up row. Only
 * `completed` lets a dependent plan start; the factory writes it at landing.
 */
export type PlanStatus = (typeof PLAN_STATUSES)[number]

/** Approved scope, architecture, and task graph consumed by the factory. */
export interface Plan {
  /** Absolute plan directory path. */
  dir: string
  /** Initially the input directory; callers set it repository-relative before execution. */
  relPath: string
  /** `0001-add-math-module`. */
  slug: string
  /** Plan-level dependencies: sibling plan slugs this plan cannot start before. */
  dependsOn: string[]
  /** Plan-level status from `PLAN.md` frontmatter. */
  status: PlanStatus
  scope: string
  architecture: string
  tasks: Task[]
  /** Full/group checks approved with PLAN.md, deferred to integration. */
  checks?: Gate[]
  /** Baseline-only feasibility proofs, executable before product implementation exists. */
  preflightChecks?: Gate[]
  /** Preparation for combined-tree integration proofs. */
  setupChecks?: Gate[]
  /** Fresh-checkout execution witnesses covering every pending task's role and setup route. */
  executionChecks?: ExecutionCheck[]
  /**
   * Programs the run's roles may run from their sandboxed shell (`cargo`, `git`, ...), discovered
   * while authoring; absent on a plan approved before toolchains were declared.
   */
  toolchains?: string[]
}

/** Approval-bound witness, never product acceptance: fixtures model prerequisites in a fresh checkout. */
export interface ExecutionCheck extends Gate {
  tasks: string[]
  role: ImplementationRole
  /** Required authoring operations, audited against packet steps; host fixture seeding is not worker authority. */
  operations?: Array<"edit" | "copy" | "shell">
  fixtures?: Array<{ source: string; target: string }>
  /** Explicit shell steps are allowed only for architect-owned witnesses/tasks. */
  actions?: Gate[]
  /** Source-specific feasibility proofs, not future task or full-product acceptance gates. */
  constraints?: ExecutionConstraint[]
}

/** One task's (or $integration's) independently reviewed constraint and its real source closure. */
export interface ExecutionConstraint {
  task: string
  name: string
  sources: string[]
  checks: Gate[]
}

/** Named shell proof run in the task or integration worktree; zero exit means success. */
export interface Gate {
  name: string
  command: string
  /** Unscoped legacy gates run at integration only; task gates must be explicitly lightweight. */
  scope?: "task" | "integration"
  /** A repository invariant that also judges incomplete plan trees after task landings. */
  afterLanding?: true
  /** Complete repo-relative input globs; enables content-addressed reuse when supplied. */
  inputs?: string[]
  /** Execution deadline in milliseconds; absent uses the host default. */
  timeoutMs?: number
  /**
   * Approved command that corrects what this gate checks (a formatter for a formatter
   * check). The host alone runs it, when the gate fails in a sweep that judges work.
   */
  fix?: string
  /** Host-resolved preparation, not a directly authorable/configurable gate field. */
  setup?: Gate[]
  /** Host-resolved: an architect runs this diagnostic by name; it judges no task, so no sweep spends on it. */
  requestOnly?: true
}

/**
 * One host tool-permission rule for a created session: `effect` applies to
 * `action` (a tool name or `*`) on resources matching the `resource` pattern.
 */
export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny"
}

/**
 * Per-role subagent models from `.makina/factory.toml [models]`. Each host's grammar
 * (`provider/model[#variant]` on the Code Mode host, `model#effort` on the direct host) is checked where the
 * reference is used, never here. Unset roles inherit the invoking session's selected model, but
 * still execute in isolated child sessions.
 */
export interface FactoryModels {
  /** Developer subagents: develop turns, gate feedback, conflict resolution. */
  developer?: string
  /** Independent, read-only reviewer subagents. */
  reviewer?: string
  /** Task consultations and takeover, integration review, and integration fix subagents. */
  architect?: string
}

/** Every accepted land strategy, in documentation order, frozen for schemas and validation. */
export const LAND_STRATEGIES = Object.freeze(["squash", "merge"] as const)

/** How an accepted plan branch lands on the base branch. */
export type LandStrategy = (typeof LAND_STRATEGIES)[number]

/** Base branch the factory lands on by default and `/makina-init` prepares. */
export const DEFAULT_BASE_BRANCH = "develop"

/** Validated factory settings with defaults applied and optional role model overrides. */
export interface FactoryConfig {
  baseBranch: string
  landStrategy: LandStrategy
  /** Maximum concurrent tasks; plan-branch landings remain serialized. */
  concurrency: number
  /** Gate executions allowed to run at the same time across the whole process. */
  gateSlots: number
  /** Fresh implementation retries; developers transfer to takeover when exhausted, assigned architects retain ownership. */
  developerRetries: number
  /** Model steps one developer turn may spend before it is stopped and escalated. */
  developerSteps: number
  /** Gate failures a live implementation session may correct in place before the fresh-retry path. */
  gateCorrections: number
  /** Plan-amendment escalations one task may spend on architect-owned plan blockers. */
  taskAmendments: number
  /** The longest a failed final plan gate may have run, in seconds, and still be run again to confirm its failure. */
  gateConfirmSeconds: number
  /** The longest one whole sweep of the opted-in gates may take, in seconds, and still run after landings during a run; zero never sweeps a landing. */
  planGateSeconds: number
  agentRetries: number
  /** Initial transient retry delay in milliseconds, doubled on each retry. */
  agentRetryBackoffMs: number
  planCriticIterations: number
  integrationReviewIterations: number
  /** Feedback rounds one request may spend before the run stops and waits for a person. */
  reviewRounds: number
  /** Require a combined-tree proof before a mode or a reload can implement a plan. */
  requireUnattendedIntegrationGate?: boolean
  /** Seconds continuous mode waits between looks when it has nothing to do. */
  watchPollSeconds: number
  journalMaxMegabytes: number
  gates: Gate[]
  models: FactoryModels
  github?: GithubSettings
  gitlab?: GitlabSettings
  azure?: AzureSettings
  jira?: JiraSettings
  source?: SourceSettings
  /** The plans auto mode and the watch choose on their own; absent, every plan. */
  planFilter?: PlanFilter
  delivery?: DeliverySettings
}

/** Whether an item taken from a source is approved by a person or by code. */
export const APPROVAL_MODES = Object.freeze(["manual", "automatic"] as const)
export type ApprovalMode = (typeof APPROVAL_MODES)[number]

/** The forges a request can be delivered to. */
export const FORGE_KINDS = Object.freeze(["github", "gitlab", "azure"] as const)
export type ForgeKind = (typeof FORGE_KINDS)[number]

/** The Jira products makina can reach; they differ in how a request is authenticated. */
export const JIRA_DEPLOYMENTS = Object.freeze(["cloud", "datacenter"] as const)
export type JiraDeployment = (typeof JIRA_DEPLOYMENTS)[number]

/**
 * The GitHub REST API versions makina's reply guards read, oldest first. A GitHub Enterprise Server
 * serves the older one alone; github.com serves both.
 */
export const GITHUB_API_VERSIONS = Object.freeze(["2022-11-28", "2026-03-10"] as const)
export type GithubApiVersion = (typeof GITHUB_API_VERSIONS)[number]

/**
 * Where a service's token comes from: the value of the environment variable `tokenEnv` names, or the
 * `tokenSource` the table says (the system keychain, and for GitHub the login of the `gh` command
 * line); a table sets exactly one.
 */
export type ServiceToken<Source extends string = "keychain"> =
  { tokenEnv: string; tokenSource?: undefined } | { tokenEnv?: undefined; tokenSource: Source }

/** How makina reaches GitHub. */
export type GithubSettings = ServiceToken<"gh" | "keychain"> & {
  apiUrl: string
  /** The REST API version every request asks for; absent, the one the server at `apiUrl` is known to serve. */
  apiVersion?: GithubApiVersion
  repository?: string
}

/** How makina reaches GitLab. */
export type GitlabSettings = ServiceToken & {
  apiUrl: string
  project?: string
}

/**
 * How makina reaches Azure DevOps with a personal access token. Every location is optional here,
 * because a remote on dev.azure.com names them.
 */
export type AzureSettings = ServiceToken & {
  /** The collection's address: `https://dev.azure.com/<organization>`, or a server's `https://<host>/<path>/<collection>`. */
  apiUrl?: string
  project?: string
  /** The Git repository's name within the project. */
  repository?: string
  /**
   * The sign-in names (`uniqueName`) of the people whose pull request comments are read as review
   * feedback. Azure DevOps cannot say who may write to a repository, so nobody is trusted unless named.
   */
  reviewers: string[]
}

/** How makina reaches Jira. */
export type JiraSettings = ServiceToken & {
  site: string
  deployment: JiraDeployment
  emailEnv?: string
}

/** The issues a GitHub, GitLab or Azure Boards source takes: every condition given must hold. */
export interface IssueFilter {
  /** Labels the issue carries, every one; empty only beside an assignee or a milestone. */
  labels: string[]
  /** The account the issue is assigned to, without a leading `@`. */
  assignee?: string
  /** The exact title of the issue's milestone. */
  milestone?: string
  /** Text the issue's title contains, case ignored; it only narrows. */
  title?: string
}

/** The plan records the modes choose on their own: those whose title or slug contains `title`, case ignored. */
export interface PlanFilter {
  title: string
}

/** Where objectives come from when not from the chat; absent means the plan records themselves. */
export type SourceSettings =
  | ({ kind: "github" | "gitlab"; approve: ApprovalMode } & IssueFilter)
  | ({ kind: "azure"; approve: ApprovalMode; started?: string; done?: string } & IssueFilter)
  | { kind: "jira"; approve: ApprovalMode; jql: string; started?: string; done?: string }

/** Delivery of a finished plan as a request; absent means a local landing. */
export interface DeliverySettings {
  kind: "pull_request"
  forge?: ForgeKind
  remote: string
  draft: boolean
}

/** Every review finding severity, most severe first; the single source for {@link Severity}. */
export const SEVERITIES = ["blocker", "major", "minor"] as const

export type Severity = (typeof SEVERITIES)[number]

/** Severity a reviewer may use for a non-blocking, pre-existing observation; every other severity blocks acceptance. */
export const NON_BLOCKING_SEVERITY: Severity = "minor"

/** Severity assumed for a finding whose reviewer omitted one, matching the verdict contract example. */
export const DEFAULT_FINDING_SEVERITY: Severity = "major"

/** Actionable review defect; optional context describes evidence and how to close it. */
export interface Finding {
  title: string
  severity?: Severity
  file?: string
  note?: string
  fix?: string
  /** The reviewer's flag that closing this finding requires a protected plan-record change. */
  planRecord?: true
  /** The id of the open review ledger entry this finding restates, reworded or re-sited. */
  restates?: string
}

/** Validated review decision; ACCEPT must carry no findings. */
export interface Verdict {
  verdict: "ACCEPT" | "REJECT"
  findings: Finding[]
  /**
   * The ids of the review ledger's entries the reviewer judged resolved at every
   * site of their defect class. An entry the verdict does not name stays open.
   */
  resolved?: string[]
}
