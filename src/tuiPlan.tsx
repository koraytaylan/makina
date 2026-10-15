/**
 * The plan review page: /makina-plan-review opens a full-page plugin route
 * that shows a staged draft — its files in a left sidebar, the selected
 * file's content in a scrollable main area — without touching the repository.
 * Approval stays an explicit chat command (/makina-plan-approve).
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Destination } from "@opencode/plugin/tui/context"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { RGBA } from "@opentui/core"
import { createSignal } from "solid-js"
import { collectDraftFiles, draftsDir, listDrafts, matchDraftName } from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { repositoryRoot } from "./git.ts"
import { ignoreRejection } from "./noop.ts"
import { listPlanningRecords, selectPlanningRecord } from "./planningBranch.ts"

/** Host-derived text and surface colors used by the read-only draft review page. */
export interface ReviewTheme {
  fg: RGBA | string
  fgMuted: RGBA | string
  accent: RGBA | string
  bg: RGBA | string
  bgRaised: RGBA | string
  bgSelected: RGBA | string
}

/** Map the host theme onto the few tokens the review page uses. */
export function reviewTheme(theme: TuiContext["theme"]): ReviewTheme {
  return {
    fg: theme.text.base,
    fgMuted: theme.text.muted,
    accent: theme.hue.accent[400],
    bg: theme.background.base,
    bgRaised: theme.background.raised.base,
    bgSelected: theme.background.raised.high,
  }
}

/** `<span>` accepts fg at runtime (TextNodeOptions) but SpanProps omits it; spread typed props instead. */
const spanFg = (fg: RGBA | string): Record<string, unknown> => ({ fg })

/** External draft location and navigation hooks; rendering never approves or publishes the draft. */
export interface PlanReviewProps {
  /** Draft name, e.g. `0004-add-math-functions`. */
  draft: string
  /** Absolute staged draft directory. */
  draftDir: string
  /** A branch review displays only the plans owned by that batch, not inherited plans. */
  planNames?: string[]
  theme: ReviewTheme
  onBack: () => void
  /** Host context; when present the page binds its own keys (tab, r, escape). */
  context?: TuiContext
}

/** Render a reloadable, read-only draft browser with lazily loaded document bodies and optional keys. */
export function PlanReview(props: PlanReviewProps) {
  const [files, setFiles] = createSignal<string[]>([])
  const [selected, setSelected] = createSignal(0)
  const [contents, setContents] = createSignal<Record<string, string>>({})
  const [pane, setPane] = createSignal<"list" | "content">("list")
  const [error, setError] = createSignal("")

  const loadFile = async (rel: string): Promise<void> => {
    const text = await readFile(join(props.draftDir, rel), "utf8").catch(() => "")
    setContents((current) => ({ ...current, [rel]: text }))
  }
  const selectFile = (index: number): void =>
    selectPlanReviewFile({
      index,
      files: files(),
      contents: contents(),
      setSelected,
      loadFile,
    })
  const reload = (): Promise<void> =>
    reloadPlanReviewFiles({
      draftDir: props.draftDir,
      selected: selected(),
      setFiles,
      setSelected,
      setContents,
      setError,
      loadFile,
      planNames: props.planNames,
    })
  ignoreRejection(reload())

  if (props.context) {
    registerPlanReviewKeys({
      context: props.context,
      togglePane: () => toggleReviewPane(setPane),
      reload,
      onBack: props.onBack,
    })
  }

  const currentText = (): string => planReviewCurrentText(files(), selected(), error(), contents())
  const help = (): string => planReviewHelp(pane())

  return (
    <PlanReviewView
      {...props}
      files={files}
      selected={selected}
      pane={pane}
      selectFile={selectFile}
      currentText={currentText}
      help={help}
    />
  )
}

function toggleReviewPane(
  setPane: (
    value: "list" | "content" | ((previous: "list" | "content") => "list" | "content"),
  ) => unknown,
): void {
  setPane((current) => (current === "list" ? "content" : "list"))
}

function planReviewCurrentText(
  files: string[],
  selected: number,
  error: string,
  contents: Record<string, string>,
): string {
  const path = files[selected]
  if (path === undefined) {
    return error === "" ? "The draft has no files yet." : error
  }
  return contents[path] ?? "Loading…"
}

function planReviewHelp(pane: "list" | "content"): string {
  if (pane === "list") {
    return "↑↓ select a file · tab content pane · r reload · esc back"
  }
  return "↑↓ scroll · tab file list · r reload · esc back"
}

function selectPlanReviewFile(options: {
  index: number
  files: string[]
  contents: Record<string, string>
  setSelected: (index: number) => unknown
  loadFile: (path: string) => Promise<void>
}): void {
  const { index, files, contents, setSelected, loadFile } = options
  setSelected(index)
  const path = files[index]
  if (path !== undefined && contents[path] === undefined) {
    ignoreRejection(loadFile(path))
  }
}

async function reloadPlanReviewFiles(options: {
  draftDir: string
  selected: number
  setFiles: (files: string[]) => unknown
  setSelected: (value: number | ((previous: number) => number)) => unknown
  setContents: (contents: Record<string, string>) => unknown
  setError: (message: string) => unknown
  loadFile: (path: string) => Promise<void>
  planNames?: string[]
}): Promise<void> {
  const { draftDir, selected, setFiles, setSelected, setContents, setError, loadFile } = options
  try {
    const all = await collectDraftFiles(draftDir)
    const found = options.planNames
      ? all.filter((path) => options.planNames?.some((name) => path.startsWith(`${name}/`)))
      : all
    setFiles(found)
    setSelected((index) => Math.min(index, Math.max(found.length - 1, 0)))
    setContents({})
    const rel = found[Math.min(selected, Math.max(found.length - 1, 0))]
    if (rel !== undefined) {
      ignoreRejection(loadFile(rel))
    }
    setError("")
  } catch (cause) {
    setFiles([])
    setContents({})
    setError(errorMessage(cause))
  }
}

function PlanReviewView(props: {
  theme: ReviewTheme
  draft: string
  draftDir: string
  files: () => string[]
  selected: () => number
  pane: () => "list" | "content"
  selectFile: (index: number) => void
  currentText: () => string
  help: () => string
}) {
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={props.theme.bg}>
      <box paddingX={1} height={1}>
        <text truncate={true}>
          <span {...spanFg(props.theme.accent)}>makina plan review</span>
          <span {...spanFg(props.theme.fg)}>
            {"  "}
            {props.draft}
          </span>
          <span {...spanFg(props.theme.fgMuted)}>
            {"  "}
            {props.draftDir}
          </span>
        </text>
      </box>
      <box flexDirection="row" flexGrow={1} minHeight={1}>
        <box width="30%" minWidth={26} maxWidth={46} backgroundColor={props.theme.bgRaised}>
          <select
            height="100%"
            options={props.files().map((rel) => ({ name: rel, description: "" }))}
            focused={props.pane() === "list"}
            selectedIndex={props.selected()}
            backgroundColor={props.theme.bgRaised}
            textColor={props.theme.fgMuted}
            selectedBackgroundColor={props.theme.bgSelected}
            selectedTextColor={props.theme.fg}
            descriptionColor={props.theme.fgMuted}
            showDescription={false}
            showScrollIndicator={true}
            wrapSelection={true}
            onChange={(index: number) => props.selectFile(index)}
          />
        </box>
        <scrollbox flexGrow={1} focused={props.pane() === "content"} stickyStart="top">
          <text fg={props.theme.fg} wrapMode="word" width="100%" paddingX={1}>
            {props.currentText()}
          </text>
        </scrollbox>
      </box>
      <box height={1} paddingX={1}>
        <text fg={props.theme.fgMuted}>{props.help()}</text>
      </box>
    </box>
  )
}

function registerPlanReviewKeys(options: {
  context: TuiContext
  togglePane: () => void
  reload: () => Promise<void>
  onBack: () => void
}): void {
  const { context, togglePane, reload, onBack } = options
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "makina.review.pane", title: "Switch pane", bind: "tab", run: togglePane },
      {
        id: "makina.review.reload",
        title: "Reload the draft",
        bind: "r",
        run: () => ignoreRejection(reload()),
      },
      { id: "makina.review.back", title: "Back", bind: "escape", run: onBack },
    ],
  }))
}

/** Register the review route and command; return the route unregistration callback. */
export function registerPlanReview(context: TuiContext): () => void {
  const unregister = context.ui.router.register({
    name: "makina-plan-review",
    render: ({ data }) => {
      const info = (data ?? {}) as {
        root?: string
        draft?: string
        planDir?: string
        planNames?: string[]
        returnTo?: Destination
      }
      const root =
        info.root ?? context.location?.directory ?? context.data.location.default().directory
      const draft = info.draft ?? ""
      return (
        <PlanReview
          draft={draft}
          draftDir={info.planDir ?? join(draftsDir(root), draft)}
          planNames={info.planNames}
          theme={reviewTheme(context.theme)}
          context={context}
          onBack={() => context.ui.router.navigate(info.returnTo ?? { type: "home" })}
        />
      )
    },
  })
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "makina.plan.review",
        title: "Review a staged makina plan draft",
        group: "Makina",
        palette: true,
        slash: { name: "makina-plan-review", arguments: true },
        run: (input?: string) => {
          openReview(context, input ?? "").catch((error) => {
            context.ui.toast.show({
              title: "Makina plan review failed",
              message: errorMessage(error),
              variant: "error",
            })
          })
        },
      },
    ],
  }))
  return unregister
}

async function openReview(context: TuiContext, input: string): Promise<void> {
  const location = context.location ?? context.data.location.default()
  const root = await repositoryRoot(location.directory)
  const requested = input.trim()
  const records = await listPlanningRecords(root)
  if (records.length > 0 && !requested.startsWith("legacy/")) {
    await openBranchReview(context, { root, records, arg: requested })
    return
  }
  const drafts = await listDrafts(root)
  if (drafts.length === 0) {
    context.ui.toast.show({
      message: "No staged plan drafts — run /makina-plan <objective> first",
      variant: "info",
      duration: 6000,
    })
    return
  }
  const arg = requested.startsWith("legacy/") ? requested.slice("legacy/".length) : requested
  let name: string | undefined
  if (arg === "") {
    if (drafts.length === 1) {
      name = drafts[0]
    } else {
      name = await context.ui.dialog.select({
        title: "Review a staged plan draft",
        options: drafts.map((draft) => ({ title: draft, value: draft })),
      })
    }
  } else {
    name = matchDraftName(drafts, arg, draftsDir(root))
    if (name === undefined) {
      context.ui.toast.show({
        title: "No such draft",
        message: `no staged draft matches '${arg}' — staged: ${drafts.join(", ")}`,
        variant: "error",
        duration: 6000,
      })
      return
    }
  }
  if (name === undefined) {
    return
  }
  const returnTo = context.ui.router.current()
  context.ui.router.navigate({
    type: "plugin",
    name: "makina-plan-review",
    data: { root, draft: name, returnTo },
  })
}

async function openBranchReview(
  context: TuiContext,
  options: { root: string; records: Awaited<ReturnType<typeof listPlanningRecords>>; arg: string },
): Promise<void> {
  const { root, records } = options
  let arg = options.arg
  if (!arg && records.length > 1) {
    const selected = await context.ui.dialog.select({
      title: "Review a planning branch",
      options: records.map((entry) => ({ title: entry.branch, value: entry.branch })),
    })
    if (!selected) return
    arg = selected
  }
  const record = selectPlanningRecord(records, arg)
  context.ui.router.navigate({
    type: "plugin",
    name: "makina-plan-review",
    data: {
      root,
      draft: record.branch,
      planDir: join(record.directory, "docs", "plans"),
      planNames: record.plans.map((plan) => plan.slug),
      returnTo: context.ui.router.current(),
    },
  })
}
