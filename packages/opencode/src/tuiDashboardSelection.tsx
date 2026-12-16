import { APPROVE_COMMAND_NAME, PLAN_COMMAND_NAME } from "@makina/core/commandText.ts"
import { dependencyViews, type PlanDependencyView } from "@makina/core/dashboardDependencies.ts"
import { dashboardTaskStatus, taskTitleLabel } from "@makina/core/dashboardTaskStatus.ts"
import {
  flattenTree,
  planIdentity,
  type TreeItem,
  treeBranchKey,
  treeParentIndex,
} from "@makina/core/dashboardTree.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { formatTokenBreakdown, formatTokenStages } from "@makina/core/tokenUsage.ts"
import { createMemo } from "solid-js"
import type { DashboardSignals, PlanTimeline } from "./tuiDashboardModel.tsx"

import { fileMarkdown } from "./tuiDashboardModel.tsx"
import { executionLabel } from "./tuiDashboardTheme.tsx"
import { plainMarkdown, workMarkdown } from "./tuiDashboardWork.ts"

/** Tree-derived selection accessors over the dashboard state. */
type DashboardSelection = ReturnType<typeof dashboardSelection>
function dashboardSelection(options: {
  plans: () => DashboardPlan[]
  expanded: () => string[]
  branches: () => string[]
  views: () => PlanTimeline[]
  selected: () => number
}) {
  const { plans, expanded, selected } = options
  const treeItems = createMemo(() =>
    flattenTree({
      plans: plans(),
      expanded: expanded(),
      branches: options.branches(),
      views: options.views(),
    }),
  )
  const activeItem = (): TreeItem | undefined => treeItems()[selected()]
  const current = (): DashboardPlan | undefined => {
    const item = activeItem()
    if (item) {
      return plans()[item.planIndex]
    }
    return undefined
  }
  const currentFile = () => {
    const item = activeItem()
    if (item?.kind === "file" || item?.kind === "task") {
      return plans()[item.planIndex]?.files[item.fileIndex]
    }
  }
  const currentTask = () => {
    const item = activeItem()
    if (item?.kind === "task") {
      return plans()[item.planIndex]?.tasks[item.taskIndex]
    }
  }
  const opened = createMemo(() => {
    const owners = new Set(expanded())
    return plans().filter((plan) => owners.has(planIdentity(plan)))
  })
  const visible = createMemo(() => {
    const plan = current()
    if (plan && !opened().includes(plan)) {
      return [plan, ...opened()]
    }
    return opened()
  })
  const pending = createMemo(() => visible().find((plan) => plan.summaryOnly))
  return { treeItems, activeItem, current, currentFile, currentTask, visible, pending }
}

function expandDashboardSelection(options: {
  item: TreeItem | undefined
  state: DashboardSignals
}): void {
  const { item, state } = options
  let choice3: DashboardPlan | undefined
  if (item && item.kind !== "file") {
    choice3 = state.plans()[item.planIndex]
  } else {
    choice3 = undefined
  }
  const plan = choice3
  if (!(item && plan)) {
    return
  }
  const owner = planIdentity(plan)
  const key = treeBranchKey(owner, item)
  if (key) {
    state.setBranches((keys) => {
      if (keys.includes(key)) {
        return keys
      }
      return [...keys, key]
    })
  } else if (item.kind === "plan" && !state.expanded().includes(owner)) {
    state.setExpanded((items) => [...items, owner])
  }
}

function collapseDashboardSelection(options: {
  item: TreeItem | undefined
  state: DashboardSignals
  treeItems: TreeItem[]
  onClose: () => void
}): void {
  const { item, state, treeItems, onClose } = options
  if (!item) {
    onClose()
    return
  }
  const plan = state.plans()[item.planIndex]
  if (!plan) {
    return
  }
  const owner = planIdentity(plan)
  if (item.kind === "plan") {
    if (state.expanded().includes(owner)) {
      state.setExpanded((keys) => keys.filter((entry) => entry !== owner))
    } else {
      onClose()
    }
    return
  }
  const key = treeBranchKey(owner, item)
  if (key && state.branches().includes(key)) {
    state.setBranches((keys) => keys.filter((entry) => entry !== key))
    return
  }
  const parentIndex = treeParentIndex(treeItems, item)
  if (parentIndex >= 0) {
    state.setSelected(parentIndex)
  }
  if (item.kind === "task") {
    const parent = treeItems[parentIndex]
    const parentKey = parent && treeBranchKey(owner, parent)
    state.setBranches((keys) => keys.filter((entry) => entry !== parentKey))
  }
  if (item.kind === "file") {
    state.setExpanded((keys) => keys.filter((entry) => entry !== owner))
  }
}

function dashboardDetail(options: {
  plan: DashboardPlan | undefined
  /** Every plan, which says what waits on the selected one. */
  plans: readonly DashboardPlan[]
  file: DashboardPlan["files"][number] | undefined
  loading: boolean
  error: string
  item: TreeItem | undefined
  view: PlanTimeline | undefined
}): string {
  const { plan, file, loading, error } = options
  if (!plan) {
    if (loading) {
      return "Loading Makina plans…"
    }
    return error || `No plans found. Use /${PLAN_COMMAND_NAME} to draft a proposal.`
  }
  if (file) {
    return fileMarkdown(file)
  }
  if (options.item?.kind === "timeline") {
    return "# Timeline"
  }
  if (options.item?.kind === "tasks" || options.item?.kind === "workstream") {
    return taskBranchDetail(options.item, options.view)
  }
  return planDetailLines(plan, dependencyViews(options.plans)[options.plans.indexOf(plan)]).join(
    "\n",
  )
}

/** The summary lines of a plan's detail page; an optional field's line appears only when the field is set. */
function planDetailLines(plan: DashboardPlan, view?: PlanDependencyView): string[] {
  return [
    `# ${plan.title}`,
    `**Plan:** ${plan.slug}`,
    (plan.planningBranch && `**Planning branch:** ${plan.planningBranch}`) || "",
    (plan.planningBranch &&
      !plan.planningAuthoring &&
      `**Approve:** /${APPROVE_COMMAND_NAME} ${plan.planningBranch}`) ||
      "",
    `**Status:** ${plan.status}`,
    `**Execution:** ${executionLabel(plan)}`,
    ...(plan.dependencyBlockers === undefined
      ? []
      : [`**Blocked:** ${plan.dependencyBlockers.join("; ")}`]),
    ...dependencyLines(view),
    `**Progress:** ${plan.progress}`,
    (plan.tokens && `**Tokens:** ${formatTokenBreakdown(plan.tokens)}`) || "",
    (plan.tokenStages && `**Token stages:** ${formatTokenStages(plan.tokenStages)}`) || "",
    (plan.outcome !== "—" && `**Outcome:** ${plan.outcome}`) || "",
    (plan.readError && `**Unreadable:** ${plan.readError}`) || "",
  ].filter(Boolean)
}

/**
 * What a plan needs and what waits on it, as markdown: one line per need with its mark and, for one
 * that is not complete, why, then the plans still waiting on this one. Plan text is shown as plain words.
 */
function dependencyLines(view?: PlanDependencyView): string[] {
  if (view === undefined || (view.needs.length === 0 && view.unblocks.length === 0)) {
    return []
  }
  const lines: string[] = []
  if (view.needs.length > 0) {
    lines.push(
      "**Needs:**",
      ...view.needs.map((need) => {
        let line = `- ${need.mark} ${plainMarkdown(need.slug)}`
        if (need.detail !== undefined) {
          line += ` — ${plainMarkdown(need.detail)}`
        }
        return line
      }),
    )
  }
  if (view.unblocks.length > 0) {
    lines.push(`**Unblocks:** ${view.unblocks.map(plainMarkdown).join(", ")}`)
  }
  return lines
}

function taskBranchDetail(item: TreeItem, view?: PlanTimeline): string {
  let choice6: PlanTimeline["groups"]
  if (item.kind === "workstream") {
    choice6 = [view?.groups[item.groupIndex]].filter((group) => group !== undefined)
  } else {
    choice6 = view?.groups ?? []
  }
  const groups = choice6
  return [
    "# Tasks",
    ...groups.flatMap((group) => [
      `## ${group.label}`,
      ...group.rows.map(({ task }) => `- ${dashboardTaskStatus(task)} · ${taskTitleLabel(task)}`),
    ]),
  ].join("\n\n")
}

function createDashboardDetail(options: {
  plans: () => DashboardPlan[]
  work: () => DashboardWork | undefined
  showWork: () => boolean
  current: () => DashboardPlan | undefined
  currentFile: () => DashboardPlan["files"][number] | undefined
  activeItem: () => TreeItem | undefined
  loading: () => boolean
  error: () => string
  views: () => PlanTimeline[]
}): () => string {
  return () => {
    const plansEmpty =
      options.current() === undefined && !options.loading() && options.error() === ""
    if (options.showWork() || (plansEmpty && options.work() !== undefined)) {
      return workMarkdown(options.work())
    }
    return dashboardDetail({
      plan: options.current(),
      plans: options.plans(),
      file: options.currentFile(),
      item: options.activeItem(),
      loading: options.loading(),
      error: options.error(),
      view: options.views()[options.activeItem()?.planIndex ?? -1],
    })
  }
}

export type { DashboardSelection }
export {
  collapseDashboardSelection,
  createDashboardDetail,
  dashboardSelection,
  expandDashboardSelection,
}
