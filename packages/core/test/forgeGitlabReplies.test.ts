import { expect, test } from "bun:test"
import {
  ACCESS_LEVEL_KEY,
  CREATED_AT_KEY,
  DETAILED_MERGE_STATUS_KEY,
  DIFF_REFS_KEY,
  HAS_CONFLICTS_KEY,
  HEAD_SHA_KEY,
  MEMBERSHIP_STATE_KEY,
  MERGE_COMMIT_SHA_KEY,
  NEW_LINE_KEY,
  NEW_PATH_KEY,
  OLD_LINE_KEY,
  OLD_PATH_KEY,
  SOURCE_PROJECT_ID_KEY,
  SQUASH_COMMIT_SHA_KEY,
  TARGET_BRANCH_KEY,
  WEB_URL_KEY,
} from "../src/externalKeys.ts"
import { gitlabForge } from "../src/forgeGitlab.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { mapSequentially } from "../src/sequential.ts"
import { FAKE_GITLAB_LIMITS, type FakeGitlab, withFakeGitlab } from "./fakeGitlab.ts"
import { mergeRequestJson } from "./fakeGitlabRecords.ts"
import { BAD_REQUEST, jsonReply, rejectionOf } from "./httpServer.ts"

const PROJECT = "group/subgroup/name"
const TOKEN = "test-token"
const AT = "2026-03-01T11:00:00.000Z"
const ADA = { id: 11, username: "ada" }
/** GitLab's Developer access level. */
const DEVELOPER = 30

type Forge = ReturnType<typeof gitlabForge>
type Json = Record<string, unknown>

function withForge(body: (gitlab: FakeGitlab, forge: Forge) => Promise<void>, pageSize?: number) {
  return withFakeGitlab({ project: PROJECT, token: TOKEN, pageSize }, (gitlab) => {
    gitlab.addMember({ ...ADA, accessLevel: DEVELOPER })
    gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    return body(gitlab, gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS))
  })
}

/** The failure message of each case's call, made one after another while `matches` paths answer its body. */
function failures(
  gitlab: FakeGitlab,
  cases: readonly (readonly [unknown, () => Promise<unknown>])[],
  matches: (path: string) => boolean,
): Promise<string[]> {
  return mapSequentially(cases, async ([body, call]) => {
    gitlab.intercept((request) => {
      if (matches(request.path)) {
        return jsonReply(body)
      }
    })
    return String(await rejectionOf(call(), "call"))
  })
}

test("a merge request reply missing or mistyping a field fails naming the request and the field", async () => {
  await withForge(async (gitlab, forge) => {
    const valid = mergeRequestJson(gitlab.mergeRequest(1), 1, "https://gitlab.test/g")
    const read = () => forge.readRequest(1)
    const cases = [
      [[], read],
      [{ ...valid, iid: "1" }, read],
      [{ ...valid, [WEB_URL_KEY]: null }, read],
      [{ ...valid, state: "reopened" }, read],
      [{ ...valid, sha: null }, read],
      [{ ...valid, sha: "HEAD" }, read],
      [{ ...valid, [TARGET_BRANCH_KEY]: undefined }, read],
      [{ ...valid, [TARGET_BRANCH_KEY]: "" }, read],
      [{ ...valid, [HAS_CONFLICTS_KEY]: "no" }, read],
      [{ ...valid, [DETAILED_MERGE_STATUS_KEY]: 3 }, read],
      [{ ...valid, state: "merged", [MERGE_COMMIT_SHA_KEY]: 7 }, read],
      [{ ...valid, state: "merged", [SQUASH_COMMIT_SHA_KEY]: "abc" }, read],
      [{ ...valid, iid: 2 }, read],
    ] as const
    expect(await failures(gitlab, cases, (path) => path.endsWith("/merge_requests/1"))).toEqual(
      [
        "with something other than a merge request",
        "without a merge request number (iid)",
        "without a web address",
        "without a known state",
        "without a head commit",
        "without a head commit",
        "without a target branch",
        "without a target branch",
        "without a conflict flag",
        "with a detailed merge status that is not text",
        "with a merge commit that is not a commit id",
        "with a squash commit that is not a commit id",
        "with the merge request 2",
      ].map((missing) => `Error: GitLab answered the merge request 1 ${missing}`),
    )
  })
})

test("a malformed listing or new merge request fails naming what GitLab answered", async () => {
  await withForge(async (gitlab, forge) => {
    const valid = mergeRequestJson(gitlab.mergeRequest(1), 1, "https://gitlab.test/g")
    const find = () => forge.findRequest("plan/one")
    const draft = { branch: "plan/two", base: "main", title: "Two", body: "", draft: false }
    const open = () => forge.openRequest(draft)
    const cases = [
      [{ items: [] }, find],
      [[{ ...valid, [SOURCE_PROJECT_ID_KEY]: null }], find],
      [[{ ...valid, sha: 1 }], find],
      [{ ...valid, sha: undefined }, open],
    ] as const
    expect(await failures(gitlab, cases, (path) => path.endsWith("/merge_requests"))).toEqual([
      "Error: GitLab answered the open merge requests of the branch plan/one with a page that is not a list",
      "Error: GitLab answered the open merge requests of the branch plan/one without its source and target project ids",
      "Error: GitLab answered the open merge requests of the branch plan/one without a head commit",
      "Error: GitLab answered the new merge request of the branch plan/two without a head commit",
    ])
  })
})

test("a malformed discussion or note fails naming the merge request's discussions and the field", async () => {
  await withForge(async (gitlab, forge) => {
    const note: Json = {
      id: 5,
      body: "Rename it",
      author: ADA,
      [CREATED_AT_KEY]: AT,
      system: false,
      resolvable: true,
      resolved: false,
    }
    const read = () => forge.feedback(1, { after: undefined, own: [] })
    const discussion = (changed: Json) => [{ id: "d", notes: [{ ...note, ...changed }] }]
    const cases = [
      [[{ id: "d" }], read],
      [discussion({ system: undefined }), read],
      [discussion({ id: "5" }), read],
      [discussion({ author: { username: "ada" } }), read],
      [discussion({ author: { id: 11 } }), read],
      [discussion({ [CREATED_AT_KEY]: "1 March 2026" }), read],
      [discussion({ [CREATED_AT_KEY]: "2026-02-30T25:00:00Z" }), read],
      [discussion({ body: null }), read],
      [discussion({ resolvable: undefined }), read],
      [discussion({ resolved: undefined }), read],
      [discussion({ position: "src/a.ts" }), read],
      [discussion({ position: { [NEW_LINE_KEY]: 3 } }), read],
      [discussion({ position: { [NEW_PATH_KEY]: "src/a.ts", [NEW_LINE_KEY]: 0 } }), read],
    ] as const
    expect(await failures(gitlab, cases, (path) => path.endsWith("/discussions"))).toEqual(
      [
        "with a discussion without its notes",
        "with a note without its system flag",
        "with a note without its id",
        "with the note 5 without its author",
        "with the note 5 without its author's user name",
        "with the note 5 without an ISO 8601 creation time",
        "with the note 5 without an ISO 8601 creation time",
        "with the note 5 without its text",
        "with a note without its resolvable flag",
        "with a resolvable note without its resolved flag",
        "with a diff note position that is not an object",
        "with a diff note position without its file",
        "with a diff note position whose line is not a line number",
      ].map(
        (missing) => `Error: GitLab answered the discussions of the merge request 1 ${missing}`,
      ),
    )
  })
})

test("a posted note answered without its id is a failure, since nothing else tells it from a reviewer's", async () => {
  await withForge(async (gitlab, forge) => {
    const post = () => forge.comment(1, "Delivered.")
    const cases = [
      [[], post],
      [{ body: "Delivered." }, post],
      [{ id: "12" }, post],
    ] as const
    expect(await failures(gitlab, cases, (path) => path.endsWith("/notes"))).toEqual(
      cases.map(
        () => "Error: GitLab answered the new note on the merge request 1 without the note's id",
      ),
    )
  })
})

test("a malformed member reply fails naming the member and the field", async () => {
  await withForge(async (gitlab, forge) => {
    gitlab.addDiscussion(1, { author: ADA, body: "Rename it", at: AT })
    const read = () => forge.feedback(1, { after: undefined, own: [] })
    const cases = [
      [[], read],
      [{ id: 11, state: "active" }, read],
      [{ id: 11, [ACCESS_LEVEL_KEY]: DEVELOPER }, read],
      [{ id: 11, [ACCESS_LEVEL_KEY]: DEVELOPER, state: "active", [MEMBERSHIP_STATE_KEY]: 1 }, read],
    ] as const
    expect(await failures(gitlab, cases, (path) => path.includes("/members/"))).toEqual(
      [
        "with something other than a member",
        "without an access level",
        "without a state",
        "with a membership state that is not text",
      ].map((missing) => `Error: GitLab answered the project member 11 ${missing}`),
    )
  })
})

test("a listing longer than the client's page cap fails rather than answer part of it", async () => {
  await withForge(async (gitlab, forge) => {
    for (const index of Array.from({ length: MAX_SERVICE_PAGES + 1 }, (_, value) => value)) {
      gitlab.addDiscussion(1, { author: ADA, body: `Note ${index}`, at: AT })
    }
    const error = await rejectionOf(forge.feedback(1, { after: undefined, own: [] }), "feedback")
    expect(String(error)).toBe(
      `Error: GitLab listed the discussions of the merge request 1 on more than ${MAX_SERVICE_PAGES} pages`,
    )
  }, 1)
})

test("no failure message quotes the token", async () => {
  await withForge(async (gitlab, forge) => {
    gitlab.intercept(() => jsonReply({ message: `bad token ${TOKEN}` }, BAD_REQUEST))
    const error = await rejectionOf(forge.readRequest(1), "readRequest")
    expect(String(error)).toContain("GitLab refused GET")
    expect(String(error)).not.toContain(TOKEN)
  })
})

test("merge request accepts null has_conflicts and diff_refs.head_sha fallback, and diff notes fall back to old_path/old_line", async () => {
  await withForge(async (gitlab, forge) => {
    const valid = mergeRequestJson(gitlab.mergeRequest(1), 1, "https://gitlab.test/g")
    const tip = valid.sha as string
    gitlab.intercept((request) => {
      if (request.path.endsWith("/merge_requests/1")) {
        return jsonReply({
          ...valid,
          sha: null,
          [DIFF_REFS_KEY]: { [HEAD_SHA_KEY]: tip },
          [HAS_CONFLICTS_KEY]: null,
        })
      }
      if (request.path.endsWith("/discussions")) {
        return jsonReply([
          {
            id: "d1",
            notes: [
              {
                id: 9,
                body: "Removed file",
                author: ADA,
                [CREATED_AT_KEY]: AT,
                system: false,
                resolvable: true,
                resolved: false,
                position: { [OLD_PATH_KEY]: "src/old.ts", [OLD_LINE_KEY]: 4 },
              },
            ],
          },
        ])
      }
    })
    const mr = await forge.readRequest(1)
    expect(mr.head).toBe(tip)
    expect(mr.conflicted).toBeUndefined()
    const feedback = await forge.feedback(1, { after: undefined, own: [] })
    expect(feedback.notes[0]).toMatchObject({ file: "src/old.ts", line: 4 })
  })
})

test("a deleted-line diff note with new_path but no new_line still falls back to old_line", async () => {
  await withForge(async (gitlab, forge) => {
    const deletedLine = 5
    const position = { [NEW_PATH_KEY]: "src/a.ts", [OLD_LINE_KEY]: deletedLine }
    const note = {
      id: 1,
      body: "Deleted line",
      author: ADA,
      [CREATED_AT_KEY]: AT,
      system: false,
      resolvable: false,
      position,
    }
    gitlab.intercept((request) => {
      if (request.path.endsWith("/discussions")) {
        return jsonReply([{ id: "d1", notes: [note] }])
      }
    })
    const feedback = await forge.feedback(1, { after: undefined, own: [] })
    expect(feedback.notes[0]).toMatchObject({ file: "src/a.ts", line: deletedLine })
  })
})
