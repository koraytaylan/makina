/**
 * The names Claude Code gives its built-in tools, each declared once: the catalogue every role is allowed or
 * denied from, and the tools the role code names one by one. The rules (roleRules.ts) decide which rule action
 * each exercises.
 */

/** The tool that starts a subagent, as a role process knows it. */
const TASK_TOOL = "Task"

/**
 * The tool that starts a subagent, on the builds whose role agents run. No role agent may start one: a nested agent
 * has no binding, so its role hook would refuse all it does.
 */
const AGENT_TOOL = "Agent"

/** The built-in file reader, which opens a missing screenshot's name under its other spelling. */
const READ_TOOL = "Read"
/** The built-in search tool whose path defaults to the checkout when it names none. */
const GREP_TOOL = "Grep"
/** The built-in file-pattern tool, judged by its own pattern rules. */
const GLOB_TOOL = "Glob"

/** The built-in tool catalogue of Claude Code 2.1.312, as its init events list them. */
const BUILT_IN_TOOL_NAMES =
  "Bash CronCreate CronDelete CronList DesignSync Edit EnterWorktree ExitWorktree Glob Grep " +
  "ListAgents Monitor NotebookEdit PushNotification Read RemoteTrigger ReportFindings " +
  "ScheduleWakeup SendMessage Skill Task TaskCreate TaskGet TaskList TaskStop TaskUpdate " +
  "ToolSearch WebFetch WebSearch Workflow Write"

/** Every built-in tool a role is allowed or denied: that catalogue, and the name later builds give the subagent tool. */
const BUILT_IN_TOOLS: readonly string[] = [AGENT_TOOL, ...BUILT_IN_TOOL_NAMES.split(" ")]

export { AGENT_TOOL, BUILT_IN_TOOLS, GLOB_TOOL, GREP_TOOL, READ_TOOL, TASK_TOOL }
