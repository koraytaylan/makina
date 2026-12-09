/** Planning review words: the vocabulary a planning review decides in, and the rejecting decisions a reviewer states in its own words around its JSON blocks. */
import { jsonSpans } from "./jsonSpans.ts"
import { SEVERITY_SYNONYMS } from "./verdict.ts"

const ACCEPT_DECISION = /\bACCEPT\b/u
const NEGATION = /not|never|no|cannot|cant|wont|dont|\w+n['\u2019]t|unable\s+to/u
// Every label the shared verdict grammar reads as blocking, "major" and "blocker" included.
const SEVERITY_ALTERNATION = `(?:${Object.keys(SEVERITY_SYNONYMS)
  .filter((label) => SEVERITY_SYNONYMS[label] !== "minor")
  .join("|")})`

// The verbs a reviewer rejects in, as stems of every form: reject, decline, deny, disapprove, refuse.
const REJECTING_STEMS = /reject|declin|den(?:y|ie)|disapprov|refus/u.source
// Those verbs in the forms that decide; the third person's "rejects" describes something else.
const REJECTING_VERBS =
  /reject(?:ed|ing|ion)?|declin(?:e|ed|ing)|den(?:y|ied|ying)|disapprov(?:e|ed|ing|al)|refus(?:e|ed|ing|al)/u
    .source
// A rejection said as what the plan needs first ("changes requested", "needs revision", "send it back").
const CHANGES_ASKED =
  /changes\s+(?:are\s+)?requested|request(?:ing)?\s+changes|needs?\s+(?:changes|revision|work)|sen[dt]\s+(?:\w+\s+){0,2}back/u
    .source
// A negation and what may stand between it and the acceptance it refuses ("cannot yet be").
const REFUSAL = `(?:${NEGATION.source})\\s+(?:(?:yet|be|been|currently|really|quite)\\s+){0,2}`
// A rejecting decision, in the words that decide. Words that describe ("blocking", "issue",
// "concern", "fail") are none: a block is a blocking finding in `findings`.
const REJECTING = `(?:${REJECTING_VERBS}|${CHANGES_ASKED}|${REFUSAL}(?:accept(?:ed|able)?|approved?|ready))`
// A negation within two words before a rejection ("I do not reject", "nothing to decline", "no
// changes requested") states none; a conjunction ends the negation, so "cannot but reject" rejects.
const NEGATED_REJECTION = new RegExp(
  `\\b(?:${NEGATION.source}|nothing)\\s+(?:(?!(?:but|and|so)\\b)\\w+\\s+){0,2}(?:${REJECTING_STEMS}|${CHANGES_ASKED})`,
  "giu",
)
// Text between double quotes or backticks on one line.
const QUOTED = /"[^"\n]*"|`[^`\n]*`/gu
const SEVERAL_WORDS = /\s/u
// Where a line, a sentence or a list item opens, past its list and emphasis markers. A reviewer's
// words state its decision there; a word further in describes the plan.
const OPENING = /(?:^|[.!?]\s)[^\w\n]*/u
// The verdict grammar's own rejection opening a line or a sentence ("REJECT: no owner").
const OPENING_REJECT = new RegExp(`${OPENING.source}REJECT(?:ED)?\\b`, "mu")
// What stands after a severity or a decision that has nothing to report: a zero count or an absence.
const NO_FINDING =
  /0+\b|(?:none|nil|zero|nothing|n\/a)\b|no\s+(?:finding|issue)s?\b|[-\u2013\u2014]+(?![^\S\n]*\w)/u
const PLAN = /(?:this|the)\s+(?:plan|batch|proposal|draft|change)/u.source
// The labels a reviewer's own decision stands under, and with them those that also head a description.
const VERDICT_LABELS = /verdict|decision|final\s+answer/u.source
const DECISION_LABELS = `${VERDICT_LABELS}|status|recommendation|outcome`
// What may stand before a label ("My final verdict", "The decision").
const LABEL_DETERMINERS = /(?:(?:my|our|the|final|overall)\s+){0,2}/u.source
// What sets a label off from its value, past emphasis markers: a colon, an equals sign or a dash.
const SEPARATOR = /[^\w\n]*?(?:[:=\u2013\u2014]|\s-{1,2}\s)/u.source
// What a decision statement ends in, after at most a qualifier: the end of its clause, or the
// reason it gives. An absence after it asks for nothing ("Changes requested: none").
const DECIDED = `(?:\\s+(?:yet|for\\s+now|as\\s+(?:is|written)|at\\s+this\\s+time))?(?:[^\\w\\n]*(?:$|[.!?:;,\\u2013\\u2014])(?![^\\w\\n]*(?:${NO_FINDING.source}|no(?![^\\S\\n]*\\w)))|\\s+(?:because|since|due|pending)\\b)`
// A line or a sentence that is a rejecting decision: the decision alone, under a label or said of
// the plan, with at most the plan as its object ("Rejected.", "Cannot approve this plan.", "Not
// approved yet; no rollback step", "Status: rejected", "The verdict is REJECT.", "This plan is not
// ready.", "The batch must be rejected because task 0102 has no owner."). With other words after
// the decision, the line describes ("Rejected inputs are logged", "Outcome: rejected input is
// logged", "The change is rejected when the key is unknown").
const DECISION_STATEMENT = new RegExp(
  `${OPENING.source}(?:${LABEL_DETERMINERS}(?:${DECISION_LABELS})(?:${SEPARATOR}|\\s+is\\b)[^\\w\\n]*(?:to\\s+)?|${PLAN}\\s+(?:(?:is|must|should|has|be|been)\\s+){0,2})?${REJECTING}(?:\\s+(?:${PLAN}|this|it))?${DECIDED}`,
  "imu",
)
// A line or a sentence that opens with the label of the reviewer's own decision and holds a
// rejecting decision anywhere in the clause after it ("Verdict: pass or reject pending an owner",
// "My decision is to send the plan back"). "Is" counts only after "my" or "our": "the decision is
// to reject unknown keys" describes the plan. A clause that rejects nothing withholds nothing
// ("Verdict: no blocking issues").
const LABELED_REJECTION = new RegExp(
  `${OPENING.source}(?:${LABEL_DETERMINERS}(?:${VERDICT_LABELS})\\b${SEPARATOR}|(?:my|our)\\s+(?:(?:final|overall)\\s+)?(?:${VERDICT_LABELS})\\s+is\\b)[^\\w\\n]*[^\\n.,;:!?()\\u2013\\u2014]*?\\b${REJECTING}\\b`,
  "imu",
)
// What may stand between "I" and its decision: an auxiliary or an adverb ("I must reject", "I
// regretfully decline"). Any other word makes the sentence a description ("I checked the deny
// rules"), and so does the past ("I did not accept the first draft", "I sent it back").
const AUXILIARY =
  /would|will|must|should|shall|do|can|cannot|could|may|might|have|am|to|but|now|still|also|just|therefore|thus|hereby|going|\w+ly/u
// The reviewer deciding for itself, in the present: "I reject", "I'm declining", "I cannot
// approve", "I must request changes". A "we" speaks for the software, and "I reject nothing"
// rejects nothing.
const FIRST_PERSON_DECISION = new RegExp(
  `\\bI(?:['\\u2019]\\w+)?\\s+(?:(?:${AUXILIARY.source})\\s+){0,3}(?!(?:did|was|had)n|sent\\b)(?:(?:${REJECTING_STEMS})(?:e|y|ing)?|${CHANGES_ASKED}|${REFUSAL}(?:accept|approve))\\b(?!\\s+(?:nothing|none|no)\\b)`,
  "iu",
)
const ACCEPT_TOKENS = new RegExp(ACCEPT_DECISION.source, "gu")
// A negation within two words before the end of a text.
const TRAILING_NEGATION = new RegExp(`\\b(?:${NEGATION.source})\\s+(?:\\w+\\s+){0,2}$`, "iu")
// A severity before its colon: "High:", "**High**:", "Blockers:", "High findings:".
const SEVERITY_COLON = `${SEVERITY_ALTERNATION}s?(?:\\s+(?:finding|issue)s?)?[\\s*_]*:`
// Where a line or a list item opens: past markers, numbering and a noun such as "Finding 2".
const ITEM_OPENING =
  /^[^\w\n]*(?:\d+[.)][^\w\n]*)?(?:(?:finding|issue|blocker)s?\b[^\w\n([]*(?:\d+[^\w\n([]*)?)?/u
// A severity that opens a line or a list item and introduces a finding ("Finding (high): no
// owner", "[HIGH] no owner", "High: the plan has no rollback step", "Severity: medium"). A zero
// count or an absence introduces none ("Critical: 0", "High: none"), and a count is read past
// those before it on its line ("Critical: 0, High: 2"). A severity further in describes the plan.
const FINDING_LABEL = new RegExp(
  `${ITEM_OPENING.source}(?:[([]\\s*${SEVERITY_ALTERNATION}\\s*[)\\]]|(?:${SEVERITY_COLON}[\\s*_]*(?:${NO_FINDING.source})[\\s.,;|/]*)*${SEVERITY_COLON}(?![\\s*_]*(?:${NO_FINDING.source}))|severity\\s*[:=]\\s*${SEVERITY_ALTERNATION}\\b)`,
  "imu",
)

/**
 * A quoted span without its text when it holds several words: a quoted passage is someone
 * else's text, such as the plan's, while one quoted word may be the decision itself.
 */
function withoutPassage(quoted: string): string {
  if (SEVERAL_WORDS.test(quoted)) {
    return '""'
  }
  return quoted
}

/**
 * A reply's own words around its JSON blocks, without the quoted passages and the negated
 * rejections, which state no decision of the reviewer.
 */
function ownWords(reply: string): string {
  const blocks = jsonSpans(reply)
  const around = [
    reply.slice(0, blocks[0]?.[0]),
    ...blocks.map(([, end], index) => reply.slice(end, blocks[index + 1]?.[0])),
  ]
  return around.join("{}").replaceAll(QUOTED, withoutPassage).replaceAll(NEGATED_REJECTION, "")
}

/** Whether a negation stands within two words before an `ACCEPT` token ("cannot ACCEPT"). */
function negatesAcceptToken(words: string): boolean {
  return [...words.matchAll(ACCEPT_TOKENS)].some(({ index }) =>
    TRAILING_NEGATION.test(words.slice(0, index)),
  )
}

/**
 * Whether a reviewer's words around its JSON blocks state that it does not accept. Only a
 * rejecting decision does, read only where a decision stands: the `REJECT` token or a rejecting
 * decision that is the whole clause, opening a line or a sentence; the plan said to be rejected;
 * a decision label whose clause holds a rejecting decision; an "I" that rejects or refuses to
 * accept; a negated `ACCEPT` token; or a severity that opens a line and introduces a finding. The
 * absence of an accepting word states nothing ("Verdict: no blocking issues"), and neither does
 * what the words say of the plan ("the parser rejects unknown keys", "Critical: 0").
 */
function statesNonAcceptance(reply: string): boolean {
  const words = ownWords(reply)
  return (
    OPENING_REJECT.test(words) ||
    DECISION_STATEMENT.test(words) ||
    LABELED_REJECTION.test(words) ||
    FIRST_PERSON_DECISION.test(words) ||
    negatesAcceptToken(words) ||
    FINDING_LABEL.test(words)
  )
}

export { ACCEPT_DECISION, NEGATION, SEVERITY_ALTERNATION, statesNonAcceptance }
