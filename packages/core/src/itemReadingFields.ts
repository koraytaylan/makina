/**
 * The fields the readers' replies are made of, each parsed fail-closed: a name, a command, a list of
 * checks, a file a task changes, the keys of the tasks it waits for and its role.
 */
import { join } from "node:path"
import { excerpt } from "./excerpt.ts"
import { executionPath } from "./executionFields.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { MAKINA_DIR } from "./gitStatus.ts"
import { hostConfigurationTouch } from "./hostConfigurationPaths.ts"
import type { ReadCheck, ReadRole } from "./itemReadingTypes.ts"
import { slugPattern } from "./patterns.ts"
import { parsePlanChecks } from "./planChecks.ts"
import { characterCount } from "./planningQuestion.ts"
import { inPathTree, PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { isPlainRecord } from "./record.ts"
import { canonicalTouch, isExactFileTouch } from "./touchClaims.ts"

/** Most toolchains the item reader names. */
const MAX_READ_TOOLCHAINS = 8
/** Most setup commands the item reader names. */
const MAX_READ_SETUP = 4
/** Most checks the item reader names beside its baseline. */
const MAX_ITEM_CHECKS = 8
/** Most focused checks a part reader names for its task. */
const MAX_PART_CHECKS = 6
/** Most files one task may name. */
const MAX_READ_TOUCHES = 40
/** Longest check name, in characters. */
const MAX_CHECK_NAME_CHARACTERS = 64
/** Longest check command, in characters. */
const MAX_CHECK_COMMAND_CHARACTERS = 400
/** Longest path of one file a task names, in characters. */
const MAX_TOUCH_CHARACTERS = 300
/** Longest notes of a reader, in characters. */
const MAX_READ_NOTES_CHARACTERS = 4000
/** Longest quotation of one offending value in an issue the correction names. */
const MAX_QUOTED_VALUE_CHARACTERS = 120
/** The roles a task may be implemented by. */
const READ_ROLES: readonly ReadRole[] = ["developer", "architect"]
/** A character no command or path holds: a control character, a line break among them. */
const CONTROL_CHARACTER = /\p{Cc}/u
/** What a task's baseline check is named beside the plan's own, whose scope differs and so whose name may not repeat. */
const TASK_BASELINE_SUFFIX = "-task"
/** The keys of one check. */
const CHECK_KEYS: ReadonlySet<string> = new Set(["name", "command"])

/** The name the baseline check carries among one task's checks. */
function taskBaselineName(name: string): string {
  return `${name}${TASK_BASELINE_SUFFIX}`
}

function refuseUnknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  const unknown = Object.keys(record).filter((key) => key !== "rejected" && !allowed.has(key))
  if (unknown.length > 0) {
    throw new Error(`unknown key(s) ${unknown.join(", ")}`)
  }
}

function quoted(value: unknown): string {
  return JSON.stringify(excerpt(String(value), MAX_QUOTED_VALUE_CHARACTERS))
}

/** A bounded string that may be empty. */
function notesField(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("notes must be a string, empty when nothing is missing")
  }
  if (characterCount(value) > MAX_READ_NOTES_CHARACTERS) {
    throw new Error(`notes must be at most ${MAX_READ_NOTES_CHARACTERS} characters`)
  }
  return value
}

function listField(value: unknown, field: string, limits: { min: number; max: number }): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be a list`)
  }
  if (value.length < limits.min || value.length > limits.max) {
    throw new Error(`${field} must list ${limits.min} to ${limits.max} entries`)
  }
  return value
}

/** The name and command of one check, each held to its grammar and bound. */
function checkEntry(raw: unknown, field: string): ReadCheck {
  if (!isPlainRecord(raw)) {
    throw new Error(`${field} must be an object with name and command`)
  }
  const unknown = Object.keys(raw).filter((key) => !CHECK_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error(`${field} has unknown key(s) ${unknown.join(", ")}`)
  }
  const { name, command } = raw
  if (
    typeof name !== "string" ||
    !slugPattern.test(name) ||
    characterCount(name) > MAX_CHECK_NAME_CHARACTERS
  ) {
    throw new Error(
      `${field} name ${quoted(name)} must be lowercase words joined by single hyphens, at most ${MAX_CHECK_NAME_CHARACTERS} characters`,
    )
  }
  if (
    typeof command !== "string" ||
    command.trim() === "" ||
    CONTROL_CHARACTER.test(command) ||
    characterCount(command) > MAX_CHECK_COMMAND_CHARACTERS
  ) {
    throw new Error(
      `${field} (${name}) command must be one nonempty printable line of at most ${MAX_CHECK_COMMAND_CHARACTERS} characters`,
    )
  }
  return { name, command }
}

/** A list of checks, each unique by name and a command that proves an outcome. */
function checksField(
  value: unknown,
  field: string,
  limits: { min: number; max: number },
): ReadCheck[] {
  const checks = listField(value, field, limits).map((raw, index) =>
    checkEntry(raw, `${field}[${index}]`),
  )
  if (checks.length > 0) {
    // The plan record's own parse: unique names, and no command that proves nothing.
    parsePlanChecks(checks, "task", field)
  }
  return checks
}

/** Every name taken twice in `names`, or taken from `reserved`, as the issue a reader corrects. */
function nameCollision(
  names: readonly string[],
  reserved: ReadonlySet<string>,
): string | undefined {
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) {
      return `check name '${name}' is used twice; each check needs its own name`
    }
    if (reserved.has(name)) {
      return `check name '${name}' is already taken by a check of the repository or of the item; choose another`
    }
    seen.add(name)
  }
  return undefined
}

/** Why `touch` cannot be a file a task changes, or undefined when it can. */
function touchIssue(touch: unknown): string | undefined {
  if (typeof touch !== "string" || characterCount(touch) > MAX_TOUCH_CHARACTERS) {
    return `must be a path of at most ${MAX_TOUCH_CHARACTERS} characters`
  }
  if (!executionPath(touch) || CONTROL_CHARACTER.test(touch) || canonicalTouch(touch) !== touch) {
    return "must be a plain repository-relative path, with no '.', '..' or '.git' segment"
  }
  if (!isExactFileTouch(touch)) {
    return "must name one exact file, never a directory or a pattern"
  }
  if (inPathTree(touch, PLAN_RECORDS_ROOT) || inPathTree(touch, MAKINA_DIR)) {
    return `must not lie under ${PLAN_RECORDS_ROOT} or ${MAKINA_DIR}, which only the host writes`
  }
  const name = hostConfigurationTouch(touch)
  if (name !== undefined) {
    return `is host configuration (${name}), which no factory role changes`
  }
  return undefined
}

function touchesField(value: unknown): string[] {
  const touches = listField(value, "touches", { min: 1, max: MAX_READ_TOUCHES })
  touches.forEach((touch, index) => {
    const issue = touchIssue(touch)
    if (issue !== undefined) {
      throw new Error(`touches[${index}] ${quoted(touch)} ${issue}`)
    }
  })
  if (new Set(touches).size !== touches.length) {
    throw new Error("touches must not repeat a file")
  }
  return touches as string[]
}

/**
 * The issue of the first of `touches` that is an existing directory in the checkout `directory`, or
 * undefined when none is: a task changes files, and a directory is named by the files in it.
 */
async function directoryTouchIssue(
  touches: readonly string[],
  directory: string,
): Promise<string | undefined> {
  const found = await Promise.all(
    touches.map(async (path) => (await lstatIfPresent(join(directory, path)))?.isDirectory()),
  )
  const index = found.indexOf(true)
  const touch = touches[index]
  if (touch === undefined) {
    return undefined
  }
  return `touches[${index}] ${quoted(touch)} is a directory in the repository; name the files in it that the task changes`
}

function dependsOnField(value: unknown, keys: readonly string[]): string[] {
  if (!(Array.isArray(value) && value.every((key) => typeof key === "string"))) {
    throw new Error("dependsOn must be a list of the keys of other tasks, empty when none")
  }
  const unknown = value.filter((key) => !keys.includes(key))
  if (unknown.length > 0) {
    throw new Error(
      `dependsOn names ${unknown.map(quoted).join(", ")}, which is no other task; the others are ${keys.map(quoted).join(", ") || "none"}`,
    )
  }
  if (new Set(value).size !== value.length) {
    throw new Error("dependsOn must not repeat a key")
  }
  return value
}

function roleField(value: unknown): ReadRole {
  const role = READ_ROLES.find((candidate) => candidate === value)
  if (role === undefined) {
    throw new Error(`role must be one of ${READ_ROLES.join(", ")}`)
  }
  return role
}

export {
  checksField,
  dependsOnField,
  directoryTouchIssue,
  MAX_CHECK_COMMAND_CHARACTERS,
  MAX_ITEM_CHECKS,
  MAX_PART_CHECKS,
  MAX_READ_NOTES_CHARACTERS,
  MAX_READ_SETUP,
  MAX_READ_TOOLCHAINS,
  MAX_READ_TOUCHES,
  nameCollision,
  notesField,
  refuseUnknownKeys,
  roleField,
  taskBaselineName,
  touchesField,
}
