/**
 * The state files of one role process: its MCP config, rules and role record in the state directory,
 * and the check of Claude's transcript that picks the claude command's session flag.
 */

import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RECORD_FILE } from "@makina/claude-guard/hooks/guardSupport.ts"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import {
  lstatIfPresent,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { CLAUDE_HOME_DIRECTORY } from "@makina/core/roleHomeTrees.ts"
import type { RoleSpec } from "./roleContract.ts"

const MCP_CONFIG_FILE = "mcp.json"

const RULES_FILE = "rules.json"

/** The directory of Claude's per-project transcripts under its configuration directory. */
const CLAUDE_PROJECTS_DIRECTORY = "projects"
const TRANSCRIPT_SUFFIX = ".jsonl"

/** Largest role record read back: the record is a few keys, so this bound only refuses a runaway file. */
const MAX_ROLE_RECORD_BYTES = 65_536

/** The refusal for a state directory whose role record lacks a string session id or a boolean turn marker. */
const ROLE_RECORD_MALFORMED = "role record in the state directory is malformed"

function stateFiles(stateDir: string) {
  return {
    mcp: join(stateDir, MCP_CONFIG_FILE),
    rules: join(stateDir, RULES_FILE),
    role: join(stateDir, ROLE_RECORD_FILE),
  }
}

/**
 * Checks the state directory's record, if any: it must name this session. A record naming another
 * session refuses the start before anything is written.
 */
async function readRoleRecord(spec: RoleSpec): Promise<void> {
  const text = await readBoundedStateFile(stateFiles(spec.stateDir).role, MAX_ROLE_RECORD_BYTES)
  if (text === undefined) {
    return
  }
  const record = parseJsonText(text)
  if (record === undefined) {
    throw new Error(asRefusal("role record in the state directory is not JSON"))
  }
  if (!isPlainRecord(record) || typeof record.sessionId !== "string") {
    throw new Error(asRefusal(ROLE_RECORD_MALFORMED))
  }
  if (record.sessionId !== spec.sessionId) {
    throw new Error(asRefusal("state directory belongs to another role session"))
  }
}

/**
 * Whether Claude persisted the session's transcript in any project directory under the home's
 * configuration. Claude refuses `--session-id` for an id whose transcript exists and `--resume` for one
 * without, so the transcript alone decides the flag. An unreadable directory refuses the start.
 */
async function transcriptPersisted(sessionId: string, home: string): Promise<boolean> {
  const projects = join(home, CLAUDE_HOME_DIRECTORY, CLAUDE_PROJECTS_DIRECTORY)
  try {
    const names = await unlessMissing(readdir(projects), [])
    const stats = await Promise.all(
      names.map((name) => lstatIfPresent(join(projects, name, `${sessionId}${TRANSCRIPT_SUFFIX}`))),
    )
    return stats.some((stat) => stat?.isFile() === true)
  } catch (error) {
    throw new Error(
      asRefusal(`role transcripts under ${projects} could not be read: ${errorMessage(error)}`),
      { cause: error },
    )
  }
}

/** Writes the state directory's record of the session it belongs to, before the state it names changes. */
function writeRoleRecord(spec: RoleSpec): Promise<void> {
  return writeFileAtomic(
    stateFiles(spec.stateDir).role,
    JSON.stringify({ sessionId: spec.sessionId }),
    { mode: PRIVATE_FILE_MODE },
  )
}

export {
  CLAUDE_PROJECTS_DIRECTORY,
  MAX_ROLE_RECORD_BYTES,
  MCP_CONFIG_FILE,
  ROLE_RECORD_MALFORMED,
  RULES_FILE,
  readRoleRecord,
  stateFiles,
  transcriptPersisted,
  writeRoleRecord,
}
