/** Error raised when a repair exhausts its budget and needs user answers before continuing. */
class RepairNeedsAnswersError extends Error {
  readonly questions: readonly string[]

  constructor(message: string, questions: readonly string[], options?: ErrorOptions) {
    super(message, options)
    this.name = "RepairNeedsAnswersError"
    this.questions = questions
  }
}

export { RepairNeedsAnswersError }
