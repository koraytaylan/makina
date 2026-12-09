/**
 * A plan branch that brings a change of host configuration, refused before any final plan gate runs on
 * it. Its message is the cause a person reads at the end of a run, naming the paths and how to take them
 * out of the plan branch. A catcher whose state cannot follow that advice words its own cause from
 * {@link rule}, the finished sentence naming the paths, and {@link planBranch}. The run settles stopped
 * with that cause, never failed: an automatic repair would ask a role to change host configuration,
 * which only a person does.
 */
export class HostConfigurationRefusedError extends Error {
  /** The finished sentence naming the paths and why no role changes them. */
  readonly rule: string
  /** The plan branch that holds the change. */
  readonly planBranch: string

  constructor(message: string, facts: { readonly rule: string; readonly planBranch: string }) {
    super(message)
    this.rule = facts.rule
    this.planBranch = facts.planBranch
  }
}
