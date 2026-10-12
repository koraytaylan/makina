import { createSignal, onCleanup, onMount } from "solid-js"
import { join } from "node:path"
import type { RGBA } from "@opentui/core"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { Destination } from "@opencode/plugin/tui/context"
import { requestStop } from "./checkpoint.ts"
import { loadDashboardPlans, type DashboardPlan } from "./dashboard.ts"
import { draftsDir } from "./drafts.ts"

interface DashboardTheme {
  fg: RGBA | string
  muted: RGBA | string
  accent: RGBA | string
  raised: RGBA | string
  selected: RGBA | string
  background: RGBA | string
}

function dashboardTheme(context: TuiContext): DashboardTheme {
  return {
    fg: context.theme.text.base,
    muted: context.theme.text.muted,
    accent: context.theme.hue.accent[400],
    raised: context.theme.background.raised.base,
    selected: context.theme.background.raised.high,
    background: context.theme.background.base,
  }
}

function executionLabel(plan: DashboardPlan): string {
  const phase = plan.checkpoint?.phase
  if (plan.execution === "running" || plan.execution === "stop requested") {
    const task = Object.entries(plan.checkpoint?.tasks ?? {}).find(([, state]) => state.stage !== "done" && state.stage !== "failed")
    return `${plan.execution}${phase ? ` · ${phase}` : ""}${task ? ` · ${task[0]} (${task[1].stage})` : ""}`
  }
  return plan.execution
}

export interface MakinaDashboardProps {
  root: string
  returnTo: Destination
  context: TuiContext
}

export function MakinaDashboard(props: MakinaDashboardProps) {
  const [plans, setPlans] = createSignal<DashboardPlan[]>([])
  const [selected, setSelected] = createSignal(0)
  const [focusedPane, setFocusedPane] = createSignal<"plans" | "details">("plans")
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const theme = dashboardTheme(props.context)

  const reload = async (): Promise<void> => {
    try {
      const found = await loadDashboardPlans(props.root, (sessionID) => props.context.data.session.status(sessionID) === "running")
      setPlans(found)
      setSelected((index) => Math.min(index, Math.max(0, found.length - 1)))
      setError("")
    } catch (cause) {
      setError(String((cause as Error)?.message ?? cause))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void reload()
    const timer = setInterval(() => void reload(), 2_000)
    onCleanup(() => clearInterval(timer))
  })

  const current = (): DashboardPlan | undefined => plans()[selected()]

  const openReview = (plan: DashboardPlan): void => {
    props.context.ui.router.navigate({
      type: "plugin",
      name: "makina-plan-review",
      data: { root: props.root, draft: plan.slug, planDir: plan.staged ? join(draftsDir(props.root), plan.slug) : join(props.root, "docs", "plans", plan.slug), returnTo: props.context.ui.router.current() },
    })
  }

  const startOrResume = async (plan: DashboardPlan): Promise<void> => {
    if (plan.staged) {
      await props.context.ui.toast.show({ title: "Draft not runnable", message: "Approve the staged proposal before running it.", variant: "info" })
      return
    }
    if (plan.execution === "running" || plan.execution === "stop requested") {
      await props.context.ui.toast.show({ message: `${plan.slug} is already running.`, variant: "info" })
      return
    }
    try {
      let sessionID: string | undefined = plan.checkpoint?.invokingSessionID
      if (!sessionID || !props.context.data.session.get(sessionID)) {
        const route = props.returnTo
        const parentID = route.type === "session" ? route.sessionID : undefined
        const created = await props.context.client.session.create({
          ...(parentID ? { parentID } : {}),
          title: `[makina] run ${plan.slug}`,
          location: { directory: props.root },
        })
        sessionID = created.id
      }
      if (!sessionID) throw new Error("OpenCode did not return a session ID")
      await props.context.client.session.command({
        sessionID,
        name: "makina-implement",
        text: plan.slug,
        delivery: props.context.data.session.status(sessionID) === "running" ? "queue" : "steer",
      })
      if (props.context.ui.tabs.enabled()) props.context.ui.tabs.focus(sessionID)
      await props.context.ui.toast.show({ title: "Makina run started", message: `${plan.slug} is running in its session; the dashboard will update as checkpoints change.`, variant: "success" })
      await reload()
    } catch (cause) {
      await props.context.ui.toast.show({ title: "Could not start Makina run", message: String((cause as Error)?.message ?? cause), variant: "error" })
    }
  }

  const stop = async (plan: DashboardPlan): Promise<void> => {
    if (plan.execution !== "running") return
    const confirmed = await props.context.ui.dialog.confirm({
      title: `Stop ${plan.slug}?`,
      message: "Makina will finish tasks already in flight, preserve landed work, and stop before scheduling more tasks; resume later from this checkpoint.",
      label: { confirm: "Request safe stop", cancel: "Keep running" },
    })
    if (!confirmed) return
    try {
      await requestStop(props.root, plan.slug)
      await reload()
      await props.context.ui.toast.show({ title: "Stop requested", message: `${plan.slug} will stop at a safe task boundary.`, variant: "info" })
    } catch (cause) {
      await props.context.ui.toast.show({ title: "Could not request stop", message: String((cause as Error)?.message ?? cause), variant: "error" })
    }
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "makina.dashboard.refresh", title: "Refresh Makina dashboard", bind: "r", run: () => { void reload() } },
      { id: "makina.dashboard.run", title: "Run or resume selected plan", bind: "i", enabled: () => current() !== undefined, run: () => { const plan = current(); if (plan) void startOrResume(plan) } },
      { id: "makina.dashboard.stop", title: "Request safe stop", bind: "s", enabled: () => current()?.execution === "running", run: () => { const plan = current(); if (plan) void stop(plan) } },
      { id: "makina.dashboard.review", title: "Review selected plan files", bind: "v", enabled: () => current() !== undefined, run: () => { const plan = current(); if (plan) openReview(plan) } },
      { id: "makina.dashboard.pane", title: "Switch dashboard pane", bind: "tab", run: () => setFocusedPane((value) => value === "plans" ? "details" : "plans") },
      { id: "makina.dashboard.back", title: "Back", bind: "escape", run: () => props.context.ui.router.navigate(props.returnTo) },
    ],
  }))

  const detail = (): string => {
    const plan = current()
    if (!plan) return loading() ? "Loading Makina plans…" : error() || "No plans found. Use /makina-plan to draft a proposal."
    const tasks = plan.tasks.length
      ? plan.tasks.map((task) => {
          const marker = task.status === "done" ? "✓" : task.status === "failed" ? "!" : "·"
          return `${marker} ${task.id} — ${task.title}  [${task.status}${task.stage ? ` · ${task.stage}` : ""}]`
        }).join("\n")
      : "No task packets found."
    const scope = plan.scope.trim() || "No SCOPE.md available."
    return [
      `${plan.slug} — ${plan.title}`,
      `Status: ${plan.status}`,
      `Execution: ${executionLabel(plan)}`,
      `Progress: ${plan.progress}`,
      plan.outcome !== "—" ? `Outcome: ${plan.outcome}` : "",
      "",
      "Tasks",
      tasks,
      "",
      "Scope",
      scope,
    ].filter(Boolean).join("\n")
  }

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.background}>
      <box paddingX={1} height={1}>
        <text truncate={true}>
          <text fg={theme.accent}>Makina</text><text fg={theme.muted}>{`  ${props.context.ui.format.path(props.root)}  ·  ${plans().length} plan(s)`}</text>
        </text>
      </box>
      <box flexDirection="row" flexGrow={1} minHeight={1}>
        <box width="34%" minWidth={28} maxWidth={52} backgroundColor={theme.raised}>
          <select
            height="100%"
            options={plans().map((plan) => ({ name: `${plan.slug}  ${plan.staged ? "DRAFT" : plan.status}`, description: `${executionLabel(plan)} · ${plan.progress}` }))}
            focused={focusedPane() === "plans"}
            selectedIndex={selected()}
            backgroundColor={theme.raised}
            textColor={theme.muted}
            selectedBackgroundColor={theme.selected}
            selectedTextColor={theme.fg}
            descriptionColor={theme.muted}
            showDescription={true}
            showScrollIndicator={true}
            wrapSelection={true}
            onChange={(index: number) => setSelected(index)}
          />
        </box>
        <scrollbox flexGrow={1} focused={focusedPane() === "details"} stickyStart="top">
          <text fg={theme.fg} wrapMode="word" width="100%" paddingX={1}>{detail()}</text>
        </scrollbox>
      </box>
      <box height={1} paddingX={1}>
        <text fg={theme.muted}>↑↓ plan · tab pane · i run/resume · s safe stop · v view files · r refresh · esc back</text>
      </box>
    </box>
  )
}

/** Register the /makina dashboard route and command. */
export function registerMakinaDashboard(context: TuiContext): () => void {
  const unregister = context.ui.router.register({
    name: "makina-dashboard",
    render: ({ data }) => {
      const info = (data ?? {}) as { root?: string; returnTo?: Destination }
      const returnTo = info.returnTo ?? { type: "home" as const }
      return <MakinaDashboard root={info.root ?? context.location?.directory ?? context.data.location.default().directory} returnTo={returnTo} context={context} />
    },
  })
  context.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "makina.dashboard.open",
      title: "Open Makina dashboard",
      group: "Makina",
      palette: true,
      slash: { name: "makina" },
      run: () => {
        const current = context.ui.router.current()
        const data = current.type === "plugin" && current.name === "makina-dashboard" ? current.data : undefined
        const returnTo = data?.returnTo as Destination | undefined ?? current
        context.ui.router.navigate({ type: "plugin", name: "makina-dashboard", data: { root: context.location?.directory ?? context.data.location.default().directory, returnTo } })
      },
    }],
  }))
  return unregister
}
