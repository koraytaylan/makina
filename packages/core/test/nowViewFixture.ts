/** What the Now view suites share: plans, runs, items and cards written as plain data, and the inputs they make. */
import type { CardAgent } from "../src/cardAgents.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import type { DashboardPlan, DashboardTask } from "../src/dashboardTypes.ts"
import type { NowIntake, NowRunInput, NowViewInputs } from "../src/nowViewInputs.ts"
import type { NowBlock, NowCard, NowSection, NowView } from "../src/nowViewTypes.ts"
import type { StageCard } from "../src/stageRecord.ts"
import type { WorkRow } from "../src/workCardShape.ts"
import type { StoredWorkCard } from "../src/workCards.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { CARD_START, sampleCard } from "./workCardFixture.ts"

/** Milliseconds in a second and in a minute, as the fixtures count them. */
const SECOND = 1000
const MINUTE = 60_000
/** How long ago a stage and an agent entered their state. */
const STAGE_AGE = 30_000
const AGENT_AGE = 20_000
/** The length of a commit id. */
const OID_LENGTH = 40
/** The clock every view is built at. */
const RUN_LENGTH = 600_000
const NOW = CARD_START + RUN_LENGTH
/** Ten minutes before the clock, when a run was last saved. */
const SAVED = NOW - RUN_LENGTH

/** A task of a plan, with its position in the plan carried by the order of the list. */
function task(id: string, changes: Partial<DashboardTask> = {}): DashboardTask {
  return {
    id,
    title: `Task ${id}`,
    status: "todo",
    dependsOn: [],
    filePath: `docs/plans/0001-a/tasks/${id}.md`,
    ...changes,
  }
}

/** A published plan whose execution is `execution`, with `changes` applied. */
function plan(slug: string, changes: Partial<DashboardPlan> = {}): DashboardPlan {
  return {
    slug,
    title: `Plan ${slug}`,
    status: "approved",
    progress: "",
    outcome: "",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "not started",
    ...changes,
  }
}

/** A checkpoint of `slug`, saved at `SAVED`, with `changes` applied. */
function saved(slug: string, changes: Partial<Checkpoint> = {}): Checkpoint {
  return baseCheckpoint("/repo", { slug, startedAt: SAVED - MINUTE, updatedAt: SAVED, ...changes })
}

/** A tracker record of the GitHub issue `key`, in `changes`' state. */
function record(key: string, changes: Partial<NowIntake> = {}): NowIntake {
  return {
    source: "github",
    key,
    url: `https://github.example/issues/${key}`,
    title: `Issue ${key}`,
    state: "approved",
    ...changes,
  }
}

/** A stage card at `stage` since the start of the run, with `changes` applied. */
function stage(stageName: string, changes: Partial<StageCard> = {}): StageCard {
  return { stage: stageName, at: NOW - STAGE_AGE, ...changes }
}

/** One agent of a card. */
function agent(id: string, changes: Partial<CardAgent> = {}): CardAgent {
  return {
    id,
    kind: "role",
    role: "developer",
    state: "running",
    at: NOW - AGENT_AGE,
    ...changes,
  }
}

/** The records of one run: its stage cards. */
function run(slug: string, cards: Record<string, StageCard>): NowRunInput {
  return { slug, record: { cards, recent: [] } }
}

/** A reading work card, fresh, with `changes` applied. */
function reading(changes: Partial<StoredWorkCard> = {}, rows: WorkRow[] = []): StoredWorkCard {
  return { ...sampleCard({ rows }), ...changes, stale: false }
}

/** The inputs of a repository with nothing in it, with `changes` applied. */
function inputs(changes: Partial<NowViewInputs> = {}): NowViewInputs {
  return {
    plans: [],
    runs: [],
    intake: [],
    workCards: [],
    watch: { kind: "off" },
    settings: { delivers: false, selection: "the approved plans" },
    failures: [],
    ...changes,
  }
}

/** The one block of a view that holds exactly one. */
function only(view: NowView): NowBlock {
  const [block] = view.blocks
  if (view.blocks.length !== 1 || block === undefined) {
    throw new Error(`expected one block, found ${view.blocks.length}`)
  }
  return block
}

/** The section `id` of a block, or of the view's quiet lists. */
function section(from: NowBlock | NowView, id: NowSection["id"]): NowSection | undefined {
  if ("sections" in from) {
    return from.sections.find((entry) => entry.id === id)
  }
  return from.quiet.find((entry) => entry.id === id)
}

/** The cards of a section; none when it has none. */
function cardsOf(from: NowBlock | NowView, id: NowSection["id"]): NowCard[] {
  const found = section(from, id)
  if (found?.kind === "cards") {
    return [...found.cards]
  }
  return []
}

/** The labels of a section's rows; none when it has none. */
function labelsOf(from: NowBlock | NowView, id: NowSection["id"]): string[] {
  const found = section(from, id)
  if (found?.kind === "rows") {
    return found.rows.map((row) => row.label)
  }
  return []
}

export {
  agent,
  cardsOf,
  inputs,
  labelsOf,
  MINUTE,
  NOW,
  OID_LENGTH,
  only,
  plan,
  reading,
  record,
  run,
  SAVED,
  SECOND,
  saved,
  section,
  stage,
  task,
}
