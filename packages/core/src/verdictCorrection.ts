/** What a format correction may restate: only the decision its first reply itself stated, and nothing against it. */
import { jsonFences } from "./structuredReply.ts"
import { type DecisionSignal, parseVerdict, replySignals } from "./verdict.ts"
import { namesAnotherVerdict, VERDICT_WORD } from "./verdictStated.ts"

/** What may stand between that word and its value: quoting, markup, space and any separator. */
const GAP = String.raw`[^\p{L}\p{N}]*`

/** `decision` stated as a JSON verdict, in an object of any shape or in a block that does not parse. */
function stated(decision: string): DecisionSignal {
  return {
    direct: (record) => record.verdict === decision,
    patterns: [new RegExp(String.raw`"verdict"\s*:\s*"${decision}"`, "u")],
  }
}

/**
 * A verdict named as anything but exactly `decision`: under a key of any case in a parsed object, or
 * anywhere in the text, where the word, in any case, quoting or markup, is followed by another value
 * or by nothing. Text that names a verdict without `decision` right after it counts as another one,
 * unless the word comes again first, as after a label before the block that states the verdict.
 */
function statedOtherwise(decision: string): DecisionSignal {
  return {
    direct: namesAnotherVerdict(decision),
    patterns: [
      new RegExp(
        String.raw`${VERDICT_WORD}${GAP}(?![^\p{L}\p{N}])(?!${decision}(?![\p{L}\p{N}_-])|${VERDICT_WORD})`,
        "u",
      ),
    ],
  }
}

/**
 * Findings named as anything but an empty list: under a key of any case in a parsed object, or
 * anywhere in the text, where the word is not followed at once by a separator and `[]`.
 */
const FINDINGS_STATED: DecisionSignal = {
  direct: (record) =>
    Object.entries(record).some(
      ([key, value]) =>
        key.trim().toLowerCase() === "findings" && !(Array.isArray(value) && value.length === 0),
    ),
  patterns: [/findings(?!["'`*_]*\s*[:=][\s"'`*_]*\[\s*\])/iu],
}

/** `reply` with each code fence reduced to its content, so a fence's marker is never read as a value. */
function unfenced(reply: string): string {
  return jsonFences(reply).reduceRight(
    (text, fence) =>
      text.slice(0, fence.start) +
      reply.slice(fence.contentStart, fence.contentEnd) +
      text.slice(fence.end),
    reply,
  )
}

/**
 * Whether `reply` states `decision` and nothing against it: a JSON verdict that is exactly `decision`,
 * no verdict named as anything else, and none of the `contrary` signals. Only such a reply leaves a
 * format correction a decision to restate.
 */
function restatesOnly(reply: string, decision: string, ...contrary: DecisionSignal[]): boolean {
  const text = unfenced(reply)
  return (
    replySignals(text, stated(decision)) &&
    ![statedOtherwise(decision), ...contrary].some((signal) => replySignals(text, signal))
  )
}

/**
 * Whether a format correction's reply accepts what the reply it corrects did not. A correction may
 * only restate its reviewer's decision, so its ACCEPT stands only after a first reply that states
 * ACCEPT as a JSON verdict and names no verdict that is not exactly ACCEPT and no findings that are
 * not an empty list; after any other first reply, whatever its form, it is no verdict. A correction
 * that rejects is taken as it stands.
 */
function correctionDiscardsRejection(original: string, corrected: string): boolean {
  return (
    parseVerdict(corrected)?.verdict === "ACCEPT" &&
    !restatesOnly(original, "ACCEPT", FINDINGS_STATED)
  )
}

export { correctionDiscardsRejection, restatesOnly }
