/**
 * The words the Now view's pieces are made of, each list a record over the core's own union, so a word
 * the view gains and this list lacks does not compile. The pane's wire shapes (`paneNowShapes.ts`) hold
 * a value to them. Pure and mod-loadable.
 */

import type {
  NowActionKind,
  NowAgentState,
  NowBlockState,
  NowMark,
  NowSectionId,
  NowState,
  NowStep,
  NowTone,
  NowWatch,
} from "../../core/src/nowViewTypes.ts"

const TONES: Readonly<Record<NowTone, true>> = {
  work: true,
  wait: true,
  repair: true,
  failed: true,
}
const BLOCK_STATES: Readonly<Record<NowBlockState, true>> = {
  "needs you": true,
  repairing: true,
  working: true,
  "in review": true,
}
const STATES: Readonly<Record<NowState, true>> = {
  "needs you": true,
  repairing: true,
  working: true,
  watching: true,
  "in review": true,
  auto: true,
  idle: true,
}
const STEPS: Readonly<Record<NowStep, true>> = {
  plan: true,
  read: true,
  approve: true,
  implement: true,
  gates: true,
  "in review": true,
  closed: true,
  landed: true,
  repair: true,
}
const ACTION_KINDS: Readonly<Record<NowActionKind, true>> = {
  approve: true,
  start: true,
  resume: true,
  stop: true,
  retry: true,
  log: true,
  plans: true,
  item: true,
  check: true,
  repair: true,
  plan: true,
  dismiss: true,
  watch: true,
  unwatch: true,
}
const AGENT_STATES: Readonly<Record<NowAgentState, true>> = {
  queued: true,
  running: true,
  done: true,
  failed: true,
  stopped: true,
  next: true,
}
const MARKS: Readonly<Record<NowMark, true>> = {
  pending: true,
  running: true,
  done: true,
  failed: true,
  stopped: true,
  left: true,
  waiting: true,
}
const SECTION_IDS: Readonly<Record<NowSectionId, true>> = {
  "needs-you": true,
  working: true,
  verification: true,
  plan: true,
  "up-next": true,
  "after-repair": true,
  failed: true,
  "not-started": true,
  planning: true,
  waiting: true,
  done: true,
  "left-out": true,
  "also-waiting": true,
  parked: true,
  blocked: true,
  "for-watch": true,
  next: true,
  "manual-start": true,
  included: true,
  questions: true,
}
const WATCH_KINDS: Readonly<Record<NowWatch["kind"], true>> = {
  off: true,
  on: true,
  resumes: true,
  unverified: true,
  unreadable: true,
}
const SOURCES = ["github", "gitlab", "azure", "jira"]

export {
  ACTION_KINDS,
  AGENT_STATES,
  BLOCK_STATES,
  MARKS,
  SECTION_IDS,
  SOURCES,
  STATES,
  STEPS,
  TONES,
  WATCH_KINDS,
}
