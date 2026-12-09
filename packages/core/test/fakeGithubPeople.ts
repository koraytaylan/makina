/**
 * The accounts of the loopback GitHub (`fakeGithub.ts`): how each is written on what it authored, and
 * what GitHub says it may do in the repository.
 */
import { AUTHOR_ASSOCIATION_KEY } from "../src/externalKeys.ts"
import type { RepositoryRequest, RouteContext } from "./fakeGithubRoutes.ts"
import { jsonReply, NOT_FOUND } from "./httpServer.ts"

/** GitHub's `author_association` values. */
type FakeAssociation =
  | "OWNER"
  | "MEMBER"
  | "COLLABORATOR"
  | "CONTRIBUTOR"
  | "FIRST_TIMER"
  | "FIRST_TIME_CONTRIBUTOR"
  | "MANNEQUIN"
  | "NONE"

/** An account; `null` in its place is a deleted account (GitHub's `user: null`). */
interface FakePerson {
  readonly login: string
  /** Default `MEMBER`. */
  readonly association?: FakeAssociation
  /**
   * What GitHub's permission lookup answers for the account. Default `read`, which lets a person
   * comment and review but not push, so a test names `write` or `admin` where a review is to count.
   */
  readonly permission?: "admin" | "write" | "read" | "none"
  readonly bot?: boolean
}

/** Make `author` an account the repository knows, as given here; a deleted account is none. */
function remember(people: Map<string, FakePerson>, author: FakePerson | null): void {
  if (author !== null) {
    people.set(author.login, author)
  }
}

function userJson(author: FakePerson | null): Record<string, unknown> {
  if (author === null) {
    return { user: null, [AUTHOR_ASSOCIATION_KEY]: "NONE" }
  }
  let type = "User"
  if (author.bot === true) {
    type = "Bot"
  }
  return {
    user: { login: author.login, type },
    [AUTHOR_ASSOCIATION_KEY]: author.association ?? "MEMBER",
  }
}

/**
 * `GET /collaborators/<login>/permission`: the `permission` of the account the path names, the field
 * every API version answers; 404 for a login the repository does not know.
 */
function readPermission(request: RepositoryRequest, _number: number, context: RouteContext) {
  const [, , login = ""] = request.path.split("/")
  const person = context.store.people.get(decodeURIComponent(login))
  if (person === undefined) {
    return jsonReply({ message: "Not Found" }, NOT_FOUND)
  }
  return jsonReply({ permission: person.permission ?? "read", user: { login: person.login } })
}

export type { FakePerson }
export { readPermission, remember, userJson }
