/**
 * Removes secrets from text before the journal writes it, since a journal is made to be handed to someone else:
 * the values of the environment variables that hold a secret, and the shapes of well-known credentials wherever
 * they appear. It cannot know every secret a repository or a command's output may hold.
 */

/** A variable whose name says it holds a secret. */
const SECRET_VARIABLE_NAME =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|ACCESS_KEY|PRIVATE_KEY)/iu

/** The shortest value replaced wherever it appears: a shorter one is a flag or a count, and matches ordinary text. */
const MIN_SECRET_VALUE_CHARACTERS = 8

/** What stands where a secret was. */
const REDACTED = "[secret removed]"

/** Credentials recognised by their own shape. */
const SECRET_SHAPES: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{20,})/gu,
  /\bgl(?:pat|oas|dt|rt|cbt|ft|ptt)-[\w-]{16,}/gu,
  /\bsk-(?:ant-|proj-)?[\w-]{20,}/gu,
  /\bATATT3[\w=-]{20,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu,
  // Only from a token's start, so a long run that never completes one is read once.
  /(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/gu,
  // A private key's body only, as text or as a JSON string spells it, so a mere mention of its marker takes no more.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\[rn]|[A-Za-z0-9+/=\s])*(?:-----END [A-Z ]*PRIVATE KEY-----)?/gu,
]

/** An authorization header's credential, kept apart from its scheme so the scheme stays readable. */
const AUTHORIZATION_CREDENTIAL = /\b(?<scheme>Bearer|Basic)\s+[\w.~+/=-]{16,}/gu

/** The user and password a URL embeds; its scheme is bounded, so a long run of such characters stays quick to read. */
const URL_USER_INFO = /(?<scheme>\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/:@"'\\]+(?::[^\s/@"'\\]*)?@/giu

/**
 * The values to replace: those of every variable of `environment` that `named` lists or whose name says it holds a
 * secret, each as it is and as a JSON string spells it, longest first so a value that holds another goes whole.
 */
function secretValues(
  environment: Readonly<Record<string, string | undefined>>,
  named: Iterable<string>,
): string[] {
  const listed = new Set(named)
  const values = Object.entries(environment).flatMap(([name, value]) => {
    if (value === undefined || value.length < MIN_SECRET_VALUE_CHARACTERS) {
      return []
    }
    if (!(listed.has(name) || SECRET_VARIABLE_NAME.test(name))) {
      return []
    }
    return [value, JSON.stringify(value).slice(1, -1)]
  })
  return [...new Set(values)].toSorted((left, right) => right.length - left.length)
}

/** `text` with every value of `values`, every credential shape and every URL's user and password replaced. */
function withoutSecrets(text: string, values: readonly string[]): string {
  let clean = values.reduce((current, value) => current.split(value).join(REDACTED), text)
  for (const shape of SECRET_SHAPES) {
    clean = clean.replace(shape, () => REDACTED)
  }
  return clean
    .replace(AUTHORIZATION_CREDENTIAL, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(URL_USER_INFO, (_match, scheme: string) => `${scheme}***@`)
}

export { MIN_SECRET_VALUE_CHARACTERS, REDACTED, secretValues, withoutSecrets }
