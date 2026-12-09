/**
 * Whose words on GitHub count as the repository's own: the one rule the review feedback of a request
 * and the comments of an issue are read by.
 */
import { AUTHOR_ASSOCIATION_KEY } from "./externalKeys.ts"
import { replyRecord, replyString } from "./githubApi.ts"

/**
 * The `author_association` values of people the repository's owners chose: its owner, a member of the
 * organization that owns it, and an invited collaborator. An association says how a person relates
 * to the repository, not what they may do there.
 */
const CHOSEN_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
/** The account type GitHub gives an app or bot. */
const BOT_TYPE = "Bot"

/**
 * The login of the author of `record`, a review or a comment, when a person the repository's owners
 * chose wrote it; undefined for anyone else, a bot or a deleted account.
 * @throws {HttpRequestError} When the entry holds no association or a malformed author.
 */
function chosenAuthor(record: Record<string, unknown>, subject: string): string | undefined {
  const association = replyString(record, AUTHOR_ASSOCIATION_KEY, subject, "an author association")
  if (record.user === null) {
    return undefined
  }
  const user = replyRecord(record.user, subject, "an author")
  const login = replyString(user, "login", subject, "an author login")
  const type = replyString(user, "type", subject, "an author type")
  if (!CHOSEN_ASSOCIATIONS.has(association) || type === BOT_TYPE) {
    return undefined
  }
  return login
}

export { chosenAuthor }
