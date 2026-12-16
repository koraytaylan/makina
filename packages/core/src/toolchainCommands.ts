/**
 * The programs a shell command runs, as far as its plain words show them: the pure reading of a
 * check's or gate's command that the toolchain judgement of `packages/core/src/toolchains.ts` builds on.
 */
import { basename } from "node:path"

/** One toolchain name: a bare program name, never a path or shell syntax. */
const TOOLCHAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u

/** A program word written as a path from the root or the home: `/...`, `~/...` or `$HOME/...`. */
const PATH_FORM = /^(?:\/|~\/|\$HOME\/)/u

/** The program a command word runs: its name, or the basename of a path-form word. */
function programName(word: string): string {
  if (PATH_FORM.test(word)) {
    return basename(word)
  }
  return word
}

/** Shell control operators that start a new simple command. */
const COMMAND_SEPARATOR = /&&|\|\||[;|&()\n]/u

/** The blanks between a simple command's words. */
const WHITESPACE = /\s+/u

/** A leading `NAME=value` environment assignment of a simple command. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u

/** A prefix command's own argument, such as `timeout 60s`'s duration or `nice 10`'s niceness. */
const PREFIX_ARGUMENT = /^\d+(?:\.\d+)?[smhd]?$/u

/** Words that start a command without being its program. */
const COMMAND_PREFIXES = new Set(["env", "exec", "command", "time", "nice", "nohup", "timeout"])

/** Shell words a command may start with that are not programs on the `PATH`. */
const SHELL_WORDS = new Set([
  "cd",
  "export",
  "set",
  "unset",
  "test",
  "[",
  "[[",
  "true",
  "false",
  "echo",
  "printf",
  "if",
  "then",
  "else",
  "fi",
  "for",
  "while",
  "do",
  "done",
  "!",
  "{",
  "}",
])

/**
 * The program word each simple command of a shell `command` starts, as far as plain words show it: a
 * bare name, or a path form (kept as written, so its location can be judged). A relative path such as
 * `./scripts/x.sh` runs from the checkout and is not a program.
 */
function commandPrograms(command: string): string[] {
  const programs: string[] = []
  for (const segment of command.split(COMMAND_SEPARATOR)) {
    const words = segment.trim().split(WHITESPACE).filter(Boolean)
    const program = words.find(
      (word) =>
        !(
          ASSIGNMENT.test(word) ||
          COMMAND_PREFIXES.has(word) ||
          word.startsWith("-") ||
          PREFIX_ARGUMENT.test(word)
        ),
    )
    if (
      program !== undefined &&
      TOOLCHAIN_NAME.test(programName(program)) &&
      !SHELL_WORDS.has(programName(program))
    ) {
      programs.push(program)
    }
  }
  return programs
}

export {
  ASSIGNMENT,
  COMMAND_PREFIXES,
  commandPrograms,
  PATH_FORM,
  PREFIX_ARGUMENT,
  programName,
  TOOLCHAIN_NAME,
}
