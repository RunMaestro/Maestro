/**
 * Whether a line is English, for the checks that read English words (ADR-003).
 *
 * This does not name a language. It answers one question on the safe side: may
 * the live model have this line? A wrong "no" sends an English line to the
 * router, which is where every line went before live mode. A wrong "yes" lets
 * words through that no check can read. So a line has to prove that it is
 * English, and a line in doubt is not.
 */

/** Common English words. */
const ENGLISH_WORDS = new Set(
	`a about after again age all already also always and another any anything apart around ask at away back
	because been before being best better between big both bring build but by came can cannot cant change
	come could couldnt couple cut day did didnt does doesnt doing done dont down each easy either else
	enough even ever every everything explain few find finish finished first five for four from full get
	give go goes going good great had happened happens has have havent he hello help her here hi him his
	hold how i id if ill im isnt it its ive just keep kind know last later least left less let lets like
	line little long look lot made make many may maybe me mean might mind minute moment more most much
	must my name need never new next nice not nothing now of off often old on once one only open or other
	our out over own part people person place please point put question quite read really reason right
	said same say saying says second see seem send sent sentence sentences she should show since small
	some somebody someone something soon sorry start started still stop such sure take talk tell than
	thank thanks that thats the their them then there these they theyre thing things think third this
	those three through time today together tomorrow took try turn two under until up us use used very
	wait want wants was wasnt way we week well went were what whats when where which while who whole whos
	why will with without wont word words work worked working works would yeah yes yesterday yet you your
	youre am an are as bad be do hey in is man no ok okay so to too`.split(/\s+/)
);

/** What a developer says in any language: these prove nothing. */
const EITHER_WORDS = new Set(
	`agent agents api app auth backend branch bug build cache cli cluster code commit config css database
	db deploy docs endpoint endpoints error file files fix frontend git gateway infra json key lint log
	logs login merge mode npm patch pipeline pr project push queue rate release repo retry review run
	server settings spike sql tab tabs test tests token type ui update url version webhook`.split(/\s+/)
);

const LETTER_OUTSIDE_LATIN = /(?!\p{Script=Latin})\p{L}/u;

/** At least this share of the words that can prove anything must be English. */
const ENGLISH_SHARE = 0.5;

function wordsOf(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[\u2018\u2019']/g, '')
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

/** Whether a text holds a letter of another script. False is no proof of English. */
export function isPlainlyForeign(text: string): boolean {
	return LETTER_OUTSIDE_LATIN.test(text);
}

/**
 * Whether a line is English beyond doubt.
 *
 * @param names Agents and tabs. A name says nothing about the language around it.
 */
export function isClearlyEnglish(text: string, names: readonly string[] = []): boolean {
	const named = new Set(names.flatMap(wordsOf));
	const words = wordsOf(text).filter((word) => !named.has(word) && !/^\d+$/.test(word));
	if (LETTER_OUTSIDE_LATIN.test(words.join(' '))) return false;
	const telling = words.filter((word) => !EITHER_WORDS.has(word));
	const english = telling.filter((word) => ENGLISH_WORDS.has(word));
	return english.length > 0 && english.length >= telling.length * ENGLISH_SHARE;
}
