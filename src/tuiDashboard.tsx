import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { join } from "node:path"
import type { RGBA, SyntaxStyle } from "@opentui/core"
import { generateSyntax } from "@opencode/theme/tui"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { requestStop } from "./checkpoint.ts"
import { loadDashboardPlans, type DashboardPlan } from "./dashboard.ts"

type PlanTreeItem = { kind: "plan"; planIndex: number }
type FileTreeItem = { kind: "file"; planIndex: number; fileIndex: number }
type TreeItem = PlanTreeItem | FileTreeItem

function flattenTree(plans: DashboardPlan[], expanded: string[]): TreeItem[] {
  return plans.flatMap((plan, planIndex) => [
    { kind: "plan" as const, planIndex },
    ...(expanded.includes(plan.slug) ? plan.files.map((_, fileIndex) => ({ kind: "file" as const, planIndex, fileIndex })) : []),
  ])
}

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

function compactLabel(value: string, limit = 26): string {
  const chars = [...value]
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`
}

/**
 * The TUI's selected model as a session-create model ref, or undefined when
 * nothing is selected. Sessions makina creates are pinned to it: a model-less
 * session is resolved by the host to an arbitrary catalog default the user
 * never chose.
 */
function selectedModelRef(context: TuiContext): { providerID: string; id: string; variant?: string } | undefined {
  const current = context.ui.model.current()
  if (!current || !current.providerID || !current.modelID) return undefined
  return current.variant === undefined
    ? { providerID: current.providerID, id: current.modelID }
    : { providerID: current.providerID, id: current.modelID, variant: current.variant }
}

export interface MakinaDashboardProps {
  root: string
  sessionID: string
  panelWidth: number
  onClose: () => void
  context: TuiContext
}

export function MakinaDashboard(props: MakinaDashboardProps) {
  const [plans, setPlans] = createSignal<DashboardPlan[]>([])
  const [selected, setSelected] = createSignal(0)
  const [expanded, setExpanded] = createSignal<string[]>([])
  const [focusedPane, setFocusedPane] = createSignal<"plans" | "details">("plans")
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const theme = dashboardTheme(props.context)
  // The OpenCode theme package types target its pinned OpenTUI minor; the host
  // and this plugin share the same runtime SyntaxStyle instance.
  const syntaxStyle = generateSyntax(props.context.theme) as unknown as SyntaxStyle
  const sidebarLabelLimit = (): number => {
    const sidebarWidth = Math.min(52, Math.max(28, Math.floor(props.panelWidth * 0.34)))
    return Math.max(12, sidebarWidth - 5)
  }

  const reload = async (): Promise<void> => {
    try {
      const found = await loadDashboardPlans(props.root, (sessionID) => props.context.data.session.status(sessionID) === "running")
      setPlans(found)
      setSelected((index) => Math.min(index, Math.max(0, flattenTree(found, expanded()).length - 1)))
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

  const treeItems = (): TreeItem[] => flattenTree(plans(), expanded())
  const activeItem = (): TreeItem | undefined => treeItems()[selected()]
  const current = (): DashboardPlan | undefined => {
    const item = activeItem()
    return item ? plans()[item.planIndex] : undefined
  }
  const currentFile = () => {
    const item = activeItem()
    return item?.kind === "file" ? plans()[item.planIndex]?.files[item.fileIndex] : undefined
  }
  const expandSelected = (): void => {
    const item = activeItem()
    if (!item || item.kind !== "plan") return
    const slug = plans()[item.planIndex]?.slug
    if (slug && !expanded().includes(slug)) setExpanded((items) => [...items, slug])
  }
  const collapseSelected = (): void => {
    const item = activeItem()
    if (!item) {
      props.onClose()
      return
    }
    const plan = plans()[item.planIndex]
    if (!plan) {
      props.onClose()
      return
    }
    if (!expanded().includes(plan.slug)) {
      props.onClose()
      return
    }
    if (item.kind === "file") {
      const parentIndex = treeItems().findIndex((row) => row.kind === "plan" && row.planIndex === item.planIndex)
      if (parentIndex >= 0) setSelected(parentIndex)
    }
    setExpanded((items) => items.filter((slug) => slug !== plan.slug))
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
        const model = selectedModelRef(props.context)
        if (!model) {
          await props.context.ui.toast.show({
            title: "Select a model first",
            message: "Makina refuses to create a run session without a selected model — the run session is where the factory's turns evolve, and a model-less session runs on an arbitrary catalog default.",
            variant: "error",
            duration: 8000,
          })
          return
        }
        const created = await props.context.client.session.create({
          parentID: props.sessionID,
          title: `[makina] run ${plan.slug}`,
          location: { directory: props.root },
          model,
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
      { id: "makina.dashboard.pane", title: "Switch dashboard pane", bind: "tab", run: () => setFocusedPane((value) => value === "plans" ? "details" : "plans") },
      { id: "makina.dashboard.plan.previous", title: "Previous plan or file", bind: "up", enabled: () => focusedPane() === "plans" && treeItems().length > 0, run: () => setSelected((index) => (index + treeItems().length - 1) % treeItems().length) },
      { id: "makina.dashboard.plan.next", title: "Next plan or file", bind: "down", enabled: () => focusedPane() === "plans" && treeItems().length > 0, run: () => setSelected((index) => (index + 1) % treeItems().length) },
      { id: "makina.dashboard.tree.expand.right", title: "Expand selected plan", bind: "right", enabled: () => focusedPane() === "plans" && activeItem()?.kind === "plan", run: expandSelected },
      { id: "makina.dashboard.tree.expand.enter", title: "Expand selected plan", bind: "enter", enabled: () => focusedPane() === "plans" && activeItem()?.kind === "plan", run: expandSelected },
      { id: "makina.dashboard.tree.collapse", title: "Collapse plan or close Makina", bind: "left", run: collapseSelected },
      { id: "makina.dashboard.close.escape", title: "Close Makina dashboard", bind: "escape", run: props.onClose },
      { id: "makina.dashboard.close.q", title: "Close Makina dashboard", bind: "q", run: props.onClose },
    ],
  }))

  const detail = (): string => {
    const plan = current()
    if (!plan) return loading() ? "Loading Makina plans…" : error() || "No plans found. Use /makina-plan to draft a proposal."
    const file = currentFile()
    if (file) return `# ${file.path}\n\n${file.content || "_This file is empty._"}`
    const scope = plan.scope.trim() || "No SCOPE.md available."
    return [
      `# ${plan.title}`,
      `**Plan:** ${plan.slug}`,
      `**Status:** ${plan.status}`,
      `**Execution:** ${executionLabel(plan)}`,
      `**Progress:** ${plan.progress}`,
      plan.outcome !== "—" ? `**Outcome:** ${plan.outcome}` : "",
      "",
      "## Tasks",
      plan.tasks.length
        ? plan.tasks.map((task) => `- **${task.status}** — ${task.id}: ${task.title}${task.stage ? ` (${task.stage})` : ""}`).join("\n")
        : "No task packets found.",
      "",
      "## Scope",
      scope,
    ].filter(Boolean).join("\n")
  }

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.background}>
      <box flexDirection="row" paddingX={1} height={1}>
        <text fg={theme.accent}>Makina</text>
        <text fg={theme.muted} truncate={true}>{`  ${props.context.ui.format.path(props.root)}  ·  ${plans().length} plan(s)`}</text>
      </box>
      <box flexDirection="row" flexGrow={1} minHeight={1}>
        <box width="34%" minWidth={28} maxWidth={52} backgroundColor={theme.raised}>
          <select
            height="100%"
            options={treeItems().map((item) => {
              if (item.kind === "file") {
                const file = plans()[item.planIndex]?.files[item.fileIndex]
                return { name: compactLabel(`  ${file?.path ?? "unknown file"}`, sidebarLabelLimit()), description: file?.path.startsWith("tasks/") ? "Task packet" : "Plan document" }
              }
              const plan = plans()[item.planIndex]!
              const marker = expanded().includes(plan.slug) ? "▾" : "▸"
              return {
                name: compactLabel(`${marker} ${plan.slug}`, sidebarLabelLimit()),
                description: compactLabel(`${plan.staged ? "DRAFT" : plan.status} · ${executionLabel(plan)}`, sidebarLabelLimit()),
              }
            })}
            focused={false}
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
        <scrollbox flexGrow={1} focused={focusedPane() === "details"} stickyStart="top" paddingLeft={2} paddingRight={1}>
          <markdown content={detail()} syntaxStyle={syntaxStyle} fg={theme.fg} width="100%" />
        </scrollbox>
      </box>
      <box height={1} paddingX={1}>
        <text fg={theme.muted}>↑↓ navigate · →/enter expand · ← collapse/close · tab details · i run/resume · s stop · r refresh · esc/q close</text>
      </box>
    </box>
  )
}

/** Register the /makina dashboard route and command. */
export function registerMakinaDashboard(context: TuiContext): () => void {
  const panelName = "makina-dashboard"
  const [dashboardSessions, saveDashboardSessions] = context.storage.store<{ byRoot: Record<string, string> }>("makina.dashboard.sessions.v1", {
    initial: { byRoot: {} },
  })
  const unregister = context.ui.slot({
    append: "session.panel",
    render: (panel) => (
      <Show when={panel.name === panelName}>
        <MakinaDashboard
          root={context.location?.directory ?? context.data.location.default().directory}
          sessionID={panel.sessionID}
          panelWidth={panel.width}
          onClose={() => {
            panel.close()
            if (context.ui.tabs.enabled()) context.ui.tabs.close(panel.sessionID)
          }}
          context={context}
        />
      </Show>
    ),
  })
  context.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "makina.dashboard.open",
      title: "Open Makina dashboard",
      group: "Makina",
      palette: true,
      slash: { name: "makina" },
      run: () => { void openDashboardTab(context, panelName, dashboardSessions, saveDashboardSessions) },
    }],
  }))
  return unregister
}

async function openDashboardTab(
  context: TuiContext,
  panelName: string,
  dashboardSessions: { byRoot: Record<string, string> },
  saveDashboardSessions: (mutation: (draft: { byRoot: Record<string, string> }) => void) => Promise<void>,
): Promise<void> {
  const location = context.location ?? context.data.location.default()
  let session = context.data.session.list().find((candidate) =>
    !candidate.parentID &&
    candidate.location.directory === location.directory &&
    candidate.metadata?.["makina.dashboard"] === true,
  )
  if (!session) {
    const storedID = dashboardSessions.byRoot[location.directory]
    if (storedID) {
      session = await context.client.session.get({ sessionID: storedID }).catch(() => undefined)
      if (session?.location.directory !== location.directory || session?.metadata?.["makina.dashboard"] !== true) session = undefined
    }
  }
  if (!session) {
    try {
      const model = selectedModelRef(context)
      session = await context.client.session.create({
        title: "Makina",
        location,
        metadata: { "makina.dashboard": true },
        // Pin the tab session to the user's selected model too — a model-less
        // session would relay anything typed into it on an arbitrary default.
        ...(model ? { model } : {}),
      })
    } catch (cause) {
      await context.ui.toast.show({ title: "Could not open Makina", message: String((cause as Error)?.message ?? cause), variant: "error" })
      return
    }
  }
  await saveDashboardSessions((draft) => { draft.byRoot[location.directory] = session.id })

  if (context.ui.tabs.enabled()) {
    context.ui.tabs.open(session.id)
    context.ui.tabs.focus(session.id)
  } else {
    context.ui.router.navigate({ type: "session", sessionID: session.id })
  }

  const activePanel = context.ui.panel.current()
  if (activePanel?.name === panelName && activePanel.sessionID === session.id) return
  if (!context.ui.panel.open(panelName, { presentation: "fullscreen" })) {
    await context.ui.toast.show({ title: "Could not open Makina", message: "The session panel is unavailable in this view.", variant: "warning" })
  }
}
