import { expect, test } from "bun:test"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { type JiraSourceSettings, jiraSource } from "../src/sourceJira.ts"
import type { JiraDeployment } from "../src/types.ts"
import type { WorkItem } from "../src/workSource.ts"
import type { FakeJira } from "./fakeJira.ts"
import { withFakeJira } from "./fakeJira.ts"
import { BAD_REQUEST, rejectionOf } from "./httpServer.ts"
import { EMAIL, JIRA_LIMITS, jiraOptions, quotedSecrets, TOKEN } from "./sourceJiraFixture.ts"

const DEPLOYMENTS: readonly JiraDeployment[] = ["cloud", "datacenter"]

const WORKFLOW = [
  { id: "11", name: "Start Progress", to: "In Progress" },
  { id: "31", name: "Done", to: "Done" },
]

const SETTINGS: JiraSourceSettings = {
  jql: "project = ABC",
  started: "start progress",
  done: "Done",
}

function seeded(jira: FakeJira): WorkItem {
  jira.addIssue({ key: "ABC-1", summary: "One", transitions: WORKFLOW })
  return { key: "ABC-1", title: "One", body: "", url: `${jira.url}/browse/ABC-1` }
}

function posts(jira: FakeJira): readonly unknown[] {
  return jira.requests.filter((request) => request.method === "POST")
}

test.each(DEPLOYMENTS)(
  "%s: a mark with no transition set does nothing and sends nothing",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = seeded(jira)
      const source = jiraSource(jira.connection, { jql: "project = ABC" }, JIRA_LIMITS)
      await source.mark(item, "started")
      await source.mark(item, "done")
      expect(jira.requests).toEqual([])
      expect(jira.issue("ABC-1").status).toBe("To Do")
    })
  },
)

test.each(DEPLOYMENTS)(
  "%s: started applies the transition its setting names, ignoring case",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = seeded(jira)
      await jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "started")
      expect(jira.issue("ABC-1").status).toBe("In Progress")
      expect(jira.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
        "GET /rest/api/2/issue/ABC-1/transitions",
        "POST /rest/api/2/issue/ABC-1/transitions",
      ])
      expect(jira.requests[1]?.body).toEqual({ transition: { id: "11" } })
    })
  },
)

test.each(DEPLOYMENTS)(
  "%s: done applies the transition the done setting names",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = seeded(jira)
      await jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "done")
      expect(jira.issue("ABC-1").status).toBe("Done")
      expect(jira.requests[1]?.body).toEqual({ transition: { id: "31" } })
    })
  },
)

test.each(DEPLOYMENTS)(
  "%s: an issue already in the target status is left as it is",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = seeded(jira)
      jira.setStatus("ABC-1", "DONE")
      jira.setTransitions("ABC-1", [{ id: "41", name: "Reopen", to: "To Do" }])
      await jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "done")
      expect(jira.issue("ABC-1").status).toBe("DONE")
      expect(posts(jira)).toEqual([])
      const [, status] = jira.requests
      expect(`${status?.method} ${status?.path}`).toBe("GET /rest/api/2/issue/ABC-1")
      expect(status?.query.get("fields")).toBe("status")
    })
  },
)

test.each(DEPLOYMENTS)(
  "%s: a transition the issue does not offer fails naming the ones it does",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = seeded(jira)
      jira.setTransitions("ABC-1", [
        { id: "41", name: "Reopen", to: "To Do" },
        { id: "51", name: "Block", to: "Blocked" },
      ])
      const error = await rejectionOf(
        jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "done"),
        "a mark with no such transition",
      )
      expect((error as Error).message).toBe(
        'the Jira issue ABC-1 cannot take the transition "Done": it offers "Reopen", "Block", and its status is "To Do"',
      )
      expect(jira.issue("ABC-1").status).toBe("To Do")
      expect(posts(jira)).toEqual([])
      expect(quotedSecrets(error, [TOKEN, EMAIL])).toEqual([])
    })
  },
)

test.each(DEPLOYMENTS)("%s: an issue that offers no transition says so", async (deployment) => {
  await withFakeJira(jiraOptions(deployment), async (jira) => {
    const item = seeded(jira)
    jira.setTransitions("ABC-1", [])
    const error = await rejectionOf(
      jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "started"),
      "a mark on an issue with no transition",
    )
    expect((error as Error).message).toBe(
      'the Jira issue ABC-1 cannot take the transition "start progress": it offers no transition, and its status is "To Do"',
    )
    expect(posts(jira)).toEqual([])
  })
})

test.each(DEPLOYMENTS)(
  "%s: a transition Jira refuses fails with Jira's own message",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = seeded(jira)
      jira.setTransitions("ABC-1", [
        { id: "31", name: "Done", to: "Done", refusal: "Field 'resolution' is required" },
      ])
      const error = await rejectionOf(
        jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "done"),
        "a refused transition",
      )
      expect(error).toBeInstanceOf(HttpRequestError)
      expect((error as HttpRequestError).status).toBe(BAD_REQUEST)
      expect((error as Error).message).toBe(
        "Jira refused POST /rest/api/2/issue/ABC-1/transitions with 400: Field 'resolution' is required",
      )
      expect(jira.issue("ABC-1").status).toBe("To Do")
      expect(quotedSecrets(error, [TOKEN, EMAIL])).toEqual([])
    })
  },
)

test.each(DEPLOYMENTS)(
  "%s: a mark on a missing issue fails with Jira's 404",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const item = { key: "ABC-9", title: "t", body: "", url: "u" }
      const error = await rejectionOf(
        jiraSource(jira.connection, SETTINGS, JIRA_LIMITS).mark(item, "started"),
        "a mark on a missing issue",
      )
      expect((error as Error).message).toBe(
        "Jira refused GET /rest/api/2/issue/ABC-9/transitions with 404: Issue does not exist or you do not have permission to see it.",
      )
      expect(posts(jira)).toEqual([])
    })
  },
)
