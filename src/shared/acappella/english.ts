/**
 * Whether a line is English, for the checks that read English words (ADR-003).
 *
 * This does not name a language. It answers one question on the safe side: may
 * the live model have this line? A wrong "no" sends an English line to the
 * router, which is where every line went before live mode. A wrong "yes" lets
 * words through that no check can read. So a line has to prove that it is
 * English, and a line in doubt is not.
 */

/** Words that only English uses, or that no Farsi sentence in Latin letters would have. */
const ENGLISH_WORDS = new Set(
	`a about after again all already also always and another any anything apart around ask at away back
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
	youre`.split(/\s+/)
);

/**
 * Words that prove nothing. The first are English and also everyday Farsi in
 * Latin letters ("in", "to", "be", "man"). The rest are what a developer says in
 * any language.
 */
const EITHER_WORDS = new Set(
	`in to be do so an as is are am no ok okay man too hey age bad dar had
	agent agents api app auth backend branch bug build cache cli cluster code commit config css database
	db deploy docs endpoint endpoints error file files fix frontend git gateway infra json key lint log
	logs login merge mode npm patch pipeline pr project push queue rate release repo retry review run
	server settings spike sql tab tabs test tests token type ui update url version webhook`.split(/\s+/)
);

/** Everyday Farsi in Latin letters. One of them is enough: a mixed line is not English. */
const FARSI_WORDS = new Set(
	`alan alaan aslan az ba bala baram barat baraye bargard bayad bebin bede bedam befrest begam begoo
	begu bekon ben besaz beshe bezan bia biar bokon bood bud chand che chera chetor chetori chi chie
	chikar chiye chiz dadash dakhel daram dari darim daram darbare darbareye dige digeh dobare doroste
	dorost edame ejra ezafe faghat farsi fekr ghabli ghadimi ha hale hamash hamin hamoon hamun hast hastan
	hastand hastesh hatman haye hich hichi inja ino injoori ishoon kar kari kard kardam kardan karde kardi
	kare kari ke khob khoob khube khub kheili kheyli khodet kodom kodoom koja kojast kon kone konam konan
	koni konim lotfan man mano merci mersi mikham mikhad mikhay mikhaym mikone mikonam mikoni mishe mishod
	mitoni mitoonam mitooni nadare nadaram nakon nemidonam nemidoonam nemikham nemikone nemishe nist
	nistan ono oon oonja oono pas ra raft rafte ro salam sar shod shode shodan shoma shodeh tamoom tamum
	ta tanzim unja uno va vaghti vase vaseye ye yek yeki yeho zood`.split(/\s+/)
);
// "man" is English too. Alone it proves neither.
FARSI_WORDS.delete('man');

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

/**
 * Whether a text is plainly in another language: a letter from another script, or
 * a Farsi word in Latin letters. False is no proof of English.
 */
export function isPlainlyForeign(text: string): boolean {
	return LETTER_OUTSIDE_LATIN.test(text) || wordsOf(text).some((word) => FARSI_WORDS.has(word));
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
	if (words.some((word) => FARSI_WORDS.has(word))) return false;
	const telling = words.filter((word) => !EITHER_WORDS.has(word));
	const english = telling.filter((word) => ENGLISH_WORDS.has(word));
	return english.length > 0 && english.length >= telling.length * ENGLISH_SHARE;
}
