# Phase 5 design: pane, progress band, pickers and config editor

Amendment: the host exposes `ask` (two to four options, free text under Other) and no `select`,
so P5-D3 and P5-D4 use `ask` for each picker step. The steps and their validation are unchanged.

Status: closed at 78f2ab0. Units 1 to 5 are committed. The phase closed after a narrowed closing review (functional defects, behaviour bugs and host-boundary leaks only, by the user's option 3) reported no candidates. Earlier closing rounds with the full scope found wording and literal-name items; those were fixed where confirmed and are not reopened under the narrowed scope.

Status: units 1 to 4 are committed (1 pane `bb3351d`, 2 progress band `f9abae0`, 3 pickers
`9a089e1`, 4 confirmations `6312b6a`); unit 5 (README rows, this status and the mod graph check)
is committed with this line. The phase closes after the frozen review round under "Done means",
which has not been run yet.

Decisions taken (the straightforward default for each open question):

- **P5-D1 dashboard pane:** `/makina` opens the dashboard pane (`$.ui.open({ id: "makina" })`) when
  the session can draw it, and prints the Phase 4 text summary (D4) otherwise. The pane shows the same
  plan and run data as the OpenCode dashboard (`packages/core/src/dashboard.ts`), drawn by a `ui.render` hook for
  `{ component: "Pane" }`. The pane is user-opened, so it is never forced on a narrow terminal.
- **P5-D2 progress band:** an `AbovePrompt` band shows the active run's plan, stage and task counts
  while a run is active, and nothing otherwise. It reads the same progress data as the OpenCode
  progress view (`packages/core/src/progress.ts`, `packages/core/src/factoryProgress.ts`). The one-line footer status (D5) stays.
- **P5-D3 role model picker:** `/makina-model` with no arguments opens a `$.ui.select` of roles, then
  of models. The typed form `/makina-model <role> <model>[#effort]` keeps working and validates the
  same way.
- **P5-D4 config editor:** `/makina-config` with no arguments opens a `$.ui.select` of settings, then a
  `$.ui.ask` for the value. The typed form keeps working and goes through the same fail-closed
  validation as `packages/core/src/configEdit.ts`.
- **P5-D5 confirmations:** `/makina-stop` and `/makina-model-reset` ask through `$.ui.ask` when the
  session has a dialog. Without one, `--yes` is still required. This replaces the Phase 4 D2 rule,
  which assumed Claude Code had no dialogs.
- **P5-D6 refresh:** the pane and band redraw on the existing status refresh tick and on run events.
  No new timers.
- **P5-D7 rendering host:** the pane and band live in the Claude host layer (`packages/claude/src/`). Their
  element trees are built from the Claude mod's `$.ui.resolve(e)` table. Core modules stay free of
  JSX and of any host name.

## Implementation units

1. **Pane model and renderer:** the pure pane model (plan rows, run rows, empty states) and the
   `ui.render` hook for the pane. Tests cover the model, every empty state and the one-line row bounds.
2. **Progress band:** the `AbovePrompt` band over the same progress data, with bounded text.
3. **Pickers:** the role and model pickers and the setting and value pickers, all routed through the
   existing typed-command validation.
4. **Confirmations:** `$.ui.ask` for `/makina-stop` and `/makina-model-reset`, with the `--yes` fallback
   when no dialog is available.
5. **Docs and packaging:** README rows for each user-visible surface, the mod graph list in
   `test/claudePackaging.test.ts` for each new module, and this document's status.

## Done means

Each unit is committed after its focused tests and the typecheck pass. The phase closes when a
frozen review round against the findings ledger reports nothing new.
