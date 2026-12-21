/**
 * The programs a shell command runs, as far as its plain words show them: the pure reading of a
 * check's or gate's command that the toolchain judgement of `packages/core/src/toolchains.ts` builds on.
 */
import { basename } from "node:path"
import type { Gate } from "./types.ts"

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

/** Plain shell words (including quoted parts), control operators and redirects with one target. */
const SHELL_TOKEN =
  /[ \t]+|#[^\n]*|(?<end>[|;&()\n])|(?<redirect>\d*(?:>>|[<>]&?)[ \t]*)?(?<word>(?:[^ \t\n|;&()<>"'\\`]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+)|(?<unsupported>.)/gu
const QUOTED_WORD = /^(?:'(?<single>[^']*)'|"(?<double>[^"\\]*)")$/u

/** Keep quoted text in its own argument. A redirect consumes its target, never the following flags. */
function commandParts(command: string) {
  const commands: string[][] = []
  let words: string[] = []
  let complete = true
  for (const token of command.matchAll(SHELL_TOKEN)) {
    const { word, end, unsupported, redirect } = token.groups ?? {}
    if (unsupported) {
      complete = false
    }
    if (end) {
      commands.push(words)
      words = []
      // Words following a substitution still belong to the outer command.
      if (end === ")") {
        words.push(end)
      }
    } else if (word && !redirect) {
      words.push(word)
    }
  }
  commands.push(words)
  return { commands, complete }
}

/** A partial reading cannot establish a Done when. */
function simpleCommands(command: string): string[][] {
  const { commands, complete } = commandParts(command)
  if (!complete) {
    return []
  }
  return commands
}

function unquote(word: string): string {
  const quoted = QUOTED_WORD.exec(word)?.groups
  return quoted?.single ?? quoted?.double ?? word
}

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
])

const NON_COMMANDS = new Set(["fi", "for", "done", "}", ")"])
/** Shell keywords that precede a command in a condition, branch, loop or group. */
const CONTROL_PREFIXES = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{"])
const INDIRECT_COMMANDS = new Set([
  "case",
  "function",
  "coproc",
  "eval",
  "source",
  ".",
  "alias",
  "builtin",
  "declare",
  "enable",
  "hash",
  "local",
  "read",
  "readarray",
  "mapfile",
  "readonly",
  "trap",
  "typeset",
  "unalias",
])

/** Options can change PATH or consume the word that looks like the program. */
const SIMPLE_OPTION = /^(?:--|-\d+)$/u
const CHANGES_PATH = /^(?:PATH\+?=|PATH$)/u
const STATIC_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*(?:\+?=.*)?$/su
const EXPANSION = /[$`*?[{}]/u
const HOME_PREFIX = /^\$HOME\//u
const SHELL_PROGRAM = /^(?:\/bin\/)?(?:ba|da|z)?sh$/u
const CHECKOUT_PROGRAM = /^(?:\.\/|\w[\w.+-]*\/)(?:\w[\w.+-]*\/)*\w[\w.+-]*$/u
const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd", "builtin", "trap"])

/** Declaration arguments may name variables at runtime; printf can itself assign a variable. */
function changesShellLookup(program: string, args: string[]): boolean {
  if (program === "export" || program === "unset") {
    return args.some((arg) => {
      const word = unquote(arg)
      return !STATIC_VARIABLE.test(word) || CHANGES_PATH.test(word) || EXPANSION.test(word)
    })
  }
  if (program === "printf") {
    const format = unquote(args[0] ?? "")
    return format.replaceAll(/[\\'"]/gu, "").startsWith("-") || EXPANSION.test(format)
  }
  return INDIRECT_COMMANDS.has(program)
}

/** Follow simple wrappers, keeping their own program names for proof keys. */
function invocation(words: string[], programs: string[], scripts?: string[]): boolean {
  let wrapped = false
  let complete = true
  const target = words.find((word) => {
    if (CONTROL_PREFIXES.has(word) || ASSIGNMENT.test(word)) {
      return false
    }
    const program = unquote(word)
    if (COMMAND_PREFIXES.has(programName(program))) {
      wrapped = true
      if (scripts) {
        programs.push(program)
      }
      return false
    }
    if (wrapped && program.startsWith("-")) {
      complete &&= SIMPLE_OPTION.test(program)
      return false
    }
    return !(wrapped && PREFIX_ARGUMENT.test(program))
  })
  if (!target) {
    return complete
  }
  const program = unquote(target)
  const name = programName(program)
  complete &&= !changesShellLookup(program, words.slice(words.indexOf(target) + 1))
  if (NON_COMMANDS.has(target) || (!wrapped && SHELL_WORDS.has(program))) {
    return complete
  }
  if (scripts && CHECKOUT_PROGRAM.test(program)) {
    scripts.push(program)
    return complete
  }
  if (!TOOLCHAIN_NAME.test(name)) {
    return false
  }
  if (scripts || !SHELL_WORDS.has(name)) {
    programs.push(program)
  }
  return complete && !SHELL_PROGRAM.test(name) && !EXPANSION.test(program.replace(HOME_PREFIX, ""))
}

/** The tokenizer splits an unquoted substitution at the opening parenthesis, even inside an assignment. */
function indirectWord(word: string): boolean {
  return (
    CHANGES_PATH.test(unquote(word)) ||
    word.includes("$(") ||
    word.includes("`") ||
    (ASSIGNMENT.test(word) && word.endsWith("$"))
  )
}

/** Unknown executables rule out reuse, but known ones still participate in drift checks. */
function inspectCommand(command: string, proof: boolean) {
  const programs: string[] = []
  let scripts: string[] | undefined
  if (proof) {
    scripts = []
  }
  const parts = commandParts(command)
  let { complete } = parts
  for (const words of parts.commands) {
    const known = invocation(words, programs, scripts)
    if (!known || words.some(indirectWord)) {
      complete = false
    }
  }
  if (
    scripts &&
    scripts.length > 0 &&
    parts.commands.some((words) => words.some((word) => DIRECTORY_COMMANDS.has(unquote(word))))
  ) {
    complete = false
  }
  return { programs, complete, scripts: scripts ?? [] }
}

/** A check's toolchain names and paths, excluding shell builtins and checkout-relative scripts. */
function commandPrograms(command: string): string[] {
  return inspectCommand(command, false).programs
}

/** Include setup in the same proof as its gate. */
function proofPrograms(gates: Gate[]) {
  const commands = gates.flatMap((gate) => [gate, ...(gate.setup ?? [])])
  const readings = commands.map(({ command }) => inspectCommand(command, true))
  return {
    names: readings.flatMap(({ programs }) => programs),
    scripts: readings.flatMap(({ scripts }) => scripts),
    complete: readings.every((reading) => reading.complete),
  }
}

export {
  ASSIGNMENT,
  COMMAND_PREFIXES,
  CONTROL_PREFIXES,
  commandPrograms,
  PATH_FORM,
  PREFIX_ARGUMENT,
  programName,
  proofPrograms,
  SHELL_PROGRAM,
  simpleCommands,
  TOOLCHAIN_NAME,
  unquote,
}
