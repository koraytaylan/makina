/**
 * The answers of `/makina-init`: one text per setting, named by the flag that states it. The wizard of
 * a host collects them in dialogs and a person or a script states them as flags, so both reach the
 * same settings writer. Pure, importing only the refusal helper.
 */
import { refusalOf } from "./errorMessage.ts"

/** Every answer `/makina-init` takes, spelt as its flag. */
const INIT_ANSWER_KEYS = [
  "source",
  "approve",
  "labels",
  "assignee",
  "milestone",
  "jql",
  "started",
  "done",
  "site",
  "deployment",
  "email-env",
  "token-env",
  "api-url",
  "repository",
  "project",
  "reviewers",
  "delivery",
  "forge",
  "forge-token-env",
  "remote",
  "draft",
  "land-strategy",
  "concurrency",
  "architect-model",
  "developer-model",
  "reviewer-model",
  "guide",
] as const

/**
 * What `--token-env` and `--forge-token-env` take for GitHub in place of a variable's name: the login of
 * the `gh` command line is the token's source. It is no variable name, since those are upper case.
 */
const GH_LOGIN_ANSWER = "gh"

/** What `--token-env` and `--forge-token-env` take, for any service, in place of a variable's name: the token is in the system keychain, stored with `makina auth login`. */
const KEYCHAIN_ANSWER = "keychain"

/** One setting `/makina-init` is told. */
type InitAnswerKey = (typeof INIT_ANSWER_KEYS)[number]

/** What `/makina-init` was told, each answer a text; a key left out was not answered. */
type InitAnswers = Readonly<Partial<Record<InitAnswerKey, string>>>

/** The flag that says the answers are a whole setup, as a wizard gives them, so what they do not state is not kept from the settings; it takes no value. */
const SETUP_FLAG = "setup"

/** The flag that saves answers whose check failed, or that was not made; it takes no value. */
const SKIP_CHECK_FLAG = "skip-check"

/** The flag that says the wizard's own check already passed for these exact answers; it takes no value. */
const CHECKED_FLAG = "checked"

/** The flags that take no value. */
const VALUELESS_FLAGS = [SETUP_FLAG, SKIP_CHECK_FLAG, CHECKED_FLAG] as const

/** What the command's argument said: a folder, answers, whether they are a whole setup, and how checking stands. */
interface InitArguments {
  /** The folder, empty when none was named. */
  readonly folder: string
  readonly answers: InitAnswers
  readonly setup: boolean
  readonly skipCheck: boolean
  readonly checked: boolean
}

/** Where the flags begin: a `--` that starts the text or follows a space, then a lower-case letter. */
const FLAGS_START = /(?:^|\s)--(?=[a-z])/u
/** One word of the flags: a double-quoted text (a backslash escapes the next character) or a run without spaces. */
const FLAG_WORD = /"(?<quoted>(?:[^"\\]|\\.)*)"|(?<bare>\S+)/gu
/** A backslash and the character it escapes inside a quoted value. */
const ESCAPED_CHARACTER = /\\(?<escaped>.)/gu
/** The characters a quoted value must escape. */
const QUOTED_VALUE_SPECIALS = /["\\]/gu

const FLAG_PREFIX = "--"

/** The flag that states an answer. */
function answerFlag(key: InitAnswerKey): string {
  return `${FLAG_PREFIX}${key}`
}

function isAnswerKey(name: string): name is InitAnswerKey {
  return (INIT_ANSWER_KEYS as readonly string[]).includes(name)
}

/** One word of the flags, with its escapes resolved, and whether it was quoted, which makes it a value. */
interface FlagWord {
  readonly text: string
  readonly quoted: boolean
}

/** The words of a flags text. */
function flagWords(text: string): FlagWord[] {
  return [...text.matchAll(FLAG_WORD)].map((match) => {
    const { quoted, bare } = match.groups as { quoted?: string; bare?: string }
    if (quoted === undefined) {
      return { text: bare as string, quoted: false }
    }
    return {
      text: quoted.replace(ESCAPED_CHARACTER, (_whole, escaped: string) => escaped),
      quoted: true,
    }
  })
}

/** Whether a word names a flag: unquoted, and beginning with `--`. */
function isFlag(word: FlagWord): boolean {
  return !word.quoted && word.text.startsWith(FLAG_PREFIX)
}

/**
 * The answer a flag states.
 * @throws {Error} A refusal naming an unknown or repeated flag, or one without a value.
 */
function flagValue(
  name: string,
  value: FlagWord | undefined,
  answers: Partial<Record<InitAnswerKey, string>>,
): [InitAnswerKey, string] {
  if (!isAnswerKey(name)) {
    const known = [...INIT_ANSWER_KEYS, ...VALUELESS_FLAGS].map((key) => `--${key}`).join(", ")
    throw new Error(refusalOf(`unknown flag --${name}; the init command takes ${known}`))
  }
  if (value === undefined || isFlag(value)) {
    throw new Error(refusalOf(`--${name} needs a value`))
  }
  if (answers[name] !== undefined) {
    throw new Error(refusalOf(`--${name} is given twice`))
  }
  return [name, value.text]
}

/**
 * Reads the flags words into answers.
 * @throws {Error} A refusal naming an unknown flag, a flag without a value, a repeated flag or a stray word.
 */
function parseFlagWords(words: readonly FlagWord[]): {
  answers: InitAnswers
  setup: boolean
  skipCheck: boolean
  checked: boolean
} {
  const answers: Partial<Record<InitAnswerKey, string>> = {}
  let setup = false
  let skipCheck = false
  let checked = false
  let index = 0
  while (index < words.length) {
    const word = words[index] as FlagWord
    if (!isFlag(word)) {
      throw new Error(
        refusalOf(`unexpected word "${word.text}" after the flags of the init command`),
      )
    }
    const name = word.text.slice(FLAG_PREFIX.length)
    index += 1
    if (name === SETUP_FLAG) {
      setup = true
    } else if (name === SKIP_CHECK_FLAG) {
      skipCheck = true
    } else if (name === CHECKED_FLAG) {
      checked = true
    } else {
      const [key, value] = flagValue(name, words[index], answers)
      answers[key] = value
      index += 1
    }
  }
  return { answers, setup, skipCheck, checked }
}

/**
 * Reads the argument of `/makina-init`: an optional folder, which may hold spaces, then flags such as
 * `--source jira --site "https://example.atlassian.net"`.
 * @throws {Error} A refusal naming an unknown flag, a flag without a value, a repeated flag or a stray word.
 */
function parseInitArguments(text: string): InitArguments {
  const start = text.search(FLAGS_START)
  if (start === -1) {
    return { folder: text.trim(), answers: {}, setup: false, skipCheck: false, checked: false }
  }
  return {
    folder: text.slice(0, start).trim(),
    ...parseFlagWords(flagWords(text.slice(start))),
  }
}

/** The flags that state `answers`, each value quoted, in the order of {@link INIT_ANSWER_KEYS}. */
function initFlags(answers: InitAnswers): string {
  return INIT_ANSWER_KEYS.flatMap((key) => {
    const value = answers[key]
    if (value === undefined) {
      return []
    }
    return [`--${key} "${value.replace(QUOTED_VALUE_SPECIALS, (special) => `\\${special}`)}"`]
  }).join(" ")
}

export type { InitAnswerKey, InitAnswers, InitArguments }
export {
  answerFlag,
  CHECKED_FLAG,
  GH_LOGIN_ANSWER,
  INIT_ANSWER_KEYS,
  initFlags,
  KEYCHAIN_ANSWER,
  parseInitArguments,
  SETUP_FLAG,
  SKIP_CHECK_FLAG,
}
