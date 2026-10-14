/** Portable authoring and execution contract installed by /makina-init. */
export const PLAN_GUIDE = `# Makina plans

A Makina plan is an approved, executable specification: an objective and scope,
architecture and safety invariants, a dependency graph of independently verifiable
task packets, and durable progress records; it is not a monolithic checklist.

## Author, review, approve

1. Run /makina-plan <objective> in this repository: a model-pinned orchestrator
   screens feasibility with an independent reviewer, then commissions an architect
   to author and independently review the draft until validation is clean.
2. Drafts remain outside the repository (normally ~/.local/state/makina/drafts/,
   overridden by MAKINA_DRAFTS_DIR); authoring must not edit repository files or Git.
3. Inspect the staged draft with /makina-plan-review <number or name> in the TUI.
4. Explicitly run /makina-plan-approve <number or name>: only approval validates,
   publishes under docs/plans/NNNN-slug/, and commits the plan, never implements it.
   Approval can renumber a draft if its number has been taken.

## Required layout and authoring rules

Each numbered plan directory contains:

- PLAN.md: YAML frontmatter objective, depends_on (sibling plan names), and status;
  the body defines scope, non-goals, constraints, and acceptance requirements.
- ARCHITECTURE.md: explicit ## Invariants, ## State, and ## Untrusted inputs
  sections, including stable INV identifiers for the guarantees tasks must prove.
- STATUS.md: plan status frontmatter and current progress, verification, and run notes.
- tasks/WWSS-slug.md: one task per packet, ordered by workstream/sequence prefix;
  filename slug matches frontmatter id, with title, workstream, kind (task or chore),
  depends_on (task IDs), gated (boolean), touches (repository-relative file paths),
  status, and merged_as (initially an empty string).

Start plan status at todo and task status at todo, with no fabricated landing OIDs.
Every task has ordered **Steps:** (at most six) and exactly one falsifiable
- **Done when:** criterion citing the INV identifiers it proves.
Every declared invariant must be proved by a task, and no task may cite undeclared
invariants; use executable proofs rather than assertions of completion.

Each packet must be junior-friendly, settle design choices, and deliver exactly
one outcome with implementation and its tests together; assign one owner per file
and use disjoint paths for safe parallel work, not whole-tree construction globs.
Do not bundle unrelated goals or compound package proofs into a single Done when.
Use only genuine prerequisite edges: task IDs must be unique, dependencies valid,
and the graph acyclic; all-gated plans and historical monolithic task lists are refused.
Task count and wave width are not capped by execution concurrency.
Validate drafts with makina_validate_plan and resolve every issue before approval.

## Commence implementation

Initialization commits its newly created scaffold files on develop; commit any
intended project changes first, ensure Git identity is configured, and use the
configured base branch (develop by default).
Configure real project checks in .makina/factory.toml before execution: lightweight
checks use scope = "task"; full suites use scope = "integration"; the default true
gate is not a meaningful project proof, and missing required proofs are blockers.
Run /makina-implement <number or docs/plans/NNNN-slug> explicitly after approval.
Plan-level depends_on prerequisites must be completed in both their STATUS.md
frontmatter and their docs/plans/STATUS.md roll-up row before implementation starts.

The host owns scheduling, isolated worktrees, branches, commits, gates, retries,
independent read-only reviews, task acceptance, landing OIDs, and final landing.
Task orchestrators delegate to developers, reviewers, and architects; developer
and reviewer roles request configured lightweight checks through makina_verify,
not raw shell commands; architects may diagnose with broader checks.
Never substitute a worker's COMPLETE report for successful host proofs and a
fresh independent ACCEPT verdict with zero findings.

## Keep records truthful

Approved objectives, scope, architecture, task requirements, and Done whens are
immutable during execution: workers must not rewrite plan files to hide unfinished
work, weaken acceptance, or manually mark tasks accepted.
The host updates task status and merged_as from verified landing evidence, writes
run notes and plan status (todo, in_progress, completed, or failed), and maintains
the shared docs/plans/STATUS.md board; progress in an integration checkout can
legitimately precede published base-branch progress until final landing.
Only successful plan-level integration gates, independent review, and verified
landing justify completed; the plan's STATUS.md and roll-up must agree, or dependent
plans fail closed instead of guessing.

Rerun /makina-implement to resume a stopped run using preserved host state;
use /makina-repair [what to check] for independently reviewed record or continuation
repairs, never fabricate completion or hand-edit checkpoints to release dependencies.
Keep approved plans and their durable progress records tracked in Git; local
.makina runtime artifacts are ignored by .makina/.gitignore, while factory.toml
remains trackable; drafts and build caches normally live outside the repository.
`
