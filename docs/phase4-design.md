# Phase 4 design: mod commands, reports and kill switch

Decisions taken (the straightforward default for each open question):

- **D1 kill switch:** `/makina-stop` writes stop markers that running sessions honor and aborts
  this session's turn. It does not try to interrupt other sessions.
- **D2 destructive commands:** `/makina-stop` and `/makina-model-reset` ask for confirmation when a
  dialog is available, and otherwise require an explicit `--yes`.
- **D3 role models:** `/makina-model <role> <model>[#effort]` sets a role; interactive pickers stay.
- **D4 dashboard:** `/makina` prints a text summary under `-p` and opens the pane in the TUI.
- **D5 footer:** a one-line status.
- **D6 final reports:** delivered as a model turn so the main chat relays them to you.
- **D7 session move:** `/makina-init` scaffolds and commits, then tells you to restart in the new location.
- **D8 mod build:** the mod is tested against Claude Code 2.1.335; the README states this.
- **D9 bridge shapes:** confirmed from `packages/claude/src/bridgeProtocol.ts` during the build.

Surfaces and transport follow the inventory in the Phase 4 design review: commands and results over
the bridge; plans, checkpoints, stop and approval markers stay in files; notices use system messages
with no model turn; progress uses the status line and toasts.
