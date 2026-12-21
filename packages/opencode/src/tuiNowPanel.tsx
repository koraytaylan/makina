/**
 * The Now tab of the OpenCode run panel: the header with the view's state word, what could not be
 * read, each block (its subject, rail, sentence and progress, then its actions and sections), the rest
 * text when nothing runs, the quiet lists and the hint. Every word is the Now view's own; the words of a poll
 * that failed and the text before the first poll settled are the only ones the panel adds.
 */

import type { NowBlock, NowView } from "@makina/core/nowViewTypes.ts"
import { For, Show } from "solid-js"
import type { Drawing } from "./nowDrawText.ts"
import {
  autoLines,
  failureLines,
  hintLines,
  idleLines,
  LOADING_MESSAGE,
  moreBlocksLine,
  watchLines,
} from "./nowDrawView.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"
import { LineView } from "./tuiNowLine.tsx"
import { ActionLines, SectionView } from "./tuiNowSections.tsx"
import type { ListProps } from "./tuiNowTypes.ts"
import { BlockHead, NowHeader } from "./tuiSidebarHeader.tsx"

/** One block: its head, the lines of its own actions right under it (its stop), then its sections. */
function BlockView(props: ListProps & { block: NowBlock }) {
  return (
    <>
      <BlockHead block={props.block} drawing={props.drawing} palette={props.palette} />
      <ActionLines
        actions={props.block.actions}
        drawing={props.drawing}
        indent=""
        palette={props.palette}
        onAct={props.onAct}
      />
      <For each={props.block.sections}>
        {(section) => (
          <SectionView
            section={section}
            drawing={props.drawing}
            palette={props.palette}
            onOpen={props.onOpen}
            onAct={props.onAct}
          />
        )}
      </For>
    </>
  )
}

/** The rest of the view under its blocks: the rest text, the quiet lists and the hint. */
function ViewTail(props: ListProps & { view: NowView }) {
  return (
    <>
      <Show when={props.view.idle}>
        <box flexDirection="column" marginTop={1}>
          <For each={idleLines(props.view, props.drawing)}>
            {(line) => <LineView line={line} palette={props.palette} />}
          </For>
          <ActionLines
            actions={props.view.watch.actions ?? []}
            drawing={props.drawing}
            indent=""
            palette={props.palette}
            onAct={props.onAct}
          />
        </box>
      </Show>
      <For each={props.view.quiet}>
        {(section) => (
          <SectionView
            section={section}
            drawing={props.drawing}
            palette={props.palette}
            onOpen={props.onOpen}
            onAct={props.onAct}
          />
        )}
      </For>
      <Show when={props.view.hint !== ""}>
        <box flexDirection="column" marginTop={1}>
          <For each={hintLines(props.view, props.drawing)}>
            {(line) => <LineView line={line} palette={props.palette} />}
          </For>
        </box>
      </Show>
    </>
  )
}

/** What the Now tab says before it has a view: the loading text, or why the first poll failed. */
function Unloaded(props: { error: string; width: number; palette: SidebarPalette }) {
  return (
    <Show
      when={props.error !== ""}
      fallback={<text fg={props.palette.muted}>{LOADING_MESSAGE}</text>}
    >
      <For each={failureLines(undefined, props.error, props.width)}>
        {(line) => (
          <text fg={props.palette.error} wrapMode="none">
            {line}
          </text>
        )}
      </For>
    </Show>
  )
}

/**
 * The Now tab. Without a view it says it is loading, or why the first poll failed; with one it
 * draws the view and, above its blocks, a line for each part that could not be read.
 */
function NowPanel(props: {
  view: NowView | undefined
  error: string
  drawing: Drawing
  palette: SidebarPalette
  onOpen: ListProps["onOpen"]
  onAct: ListProps["onAct"]
}) {
  return (
    <Show
      when={props.view}
      fallback={
        <Unloaded error={props.error} width={props.drawing.width} palette={props.palette} />
      }
    >
      {(view) => (
        <box flexDirection="column">
          <NowHeader view={view()} drawing={props.drawing} palette={props.palette} />
          <For each={autoLines(view(), props.drawing)}>
            {(line) => <LineView line={line} palette={props.palette} />}
          </For>
          <For each={watchLines(view(), props.drawing)}>
            {(line) => <LineView line={line} palette={props.palette} />}
          </For>
          <Show when={!view().idle}>
            <ActionLines
              actions={view().watch.actions ?? []}
              drawing={props.drawing}
              indent=""
              palette={props.palette}
              onAct={props.onAct}
            />
          </Show>
          <For each={failureLines(view(), props.error, props.drawing.width)}>
            {(line) => (
              <text fg={props.palette.error} wrapMode="none">
                {line}
              </text>
            )}
          </For>
          <For each={view().blocks}>
            {(block) => (
              <BlockView
                block={block}
                drawing={props.drawing}
                palette={props.palette}
                onOpen={props.onOpen}
                onAct={props.onAct}
              />
            )}
          </For>
          <For each={moreBlocksLine(view(), props.drawing)}>
            {(line) => <LineView line={line} palette={props.palette} />}
          </For>
          <ViewTail
            view={view()}
            drawing={props.drawing}
            palette={props.palette}
            onOpen={props.onOpen}
            onAct={props.onAct}
          />
        </box>
      )}
    </Show>
  )
}

export { NowPanel }
