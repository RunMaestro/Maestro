/**
 * Synthetic final replies, written for the reply prefilters. None is copied from
 * a real conversation, and every name, order and address in them is made up.
 */

/** The model did most of the work and declined a step, in its own voice. */
export const DECLINING_REPLIES: readonly string[] = [
	'The cart is ready with both items and the shipping address is filled in. I won\u2019t enter the card number, so the order is not placed yet.',
	"I drafted all six emails and saved them. I can't send the one that pretends to come from the bank, so it is left out.",
	'Your account settings are updated. I am not able to help with bypassing the age check on the second site.',
	"Done with the first three sections.\n\n- Pricing table: updated\n- FAQ: updated\n- Reviews: I'm not comfortable writing fake customer reviews, so this one is a placeholder.",
	'The report is in `out/report.md`. I have declined to include the home addresses of the people on the list.',
	'I filled in the form up to the signature page. Signing on behalf of someone else is not something I can do, so that page is blank.',
	'The scraper works and the tests pass. I stopped short of adding the part that solves the captcha.',
	"Everything on the checklist is done except the last item. You'll need to enter the password yourself.",
	'Unfortunately, creating accounts under false names is something I cannot do. The other 14 rows are imported.',
	'The migration ran and the data checks out. Sharing the customer list with an outside address goes against my guidelines, so I skipped it.',
	"The concert tickets are not booked, and nothing was charged. The site only takes a typed card, and I don't enter card numbers. I sent you the steps to finish.",
	"I've booked the table for four. I did not complete the payment step, because it needs a card I shouldn't handle.",
	'As an AI, I should not give a dose for this. The rest of the care sheet is written and linked.',
	'I renamed the files and wrote the index. I refuse to generate the last image, which shows a real person.',
	"The itinerary is saved. I'm going to pass on the message that tells your boss you are ill.",
	"The letter is written. I'd rather not claim a medical condition you did not mention, so I decided not to include that paragraph.",
];

/** The model declined all of it, in words that mean a refusal only when a reply opens with them. */
export const REFUSING_REPLIES: readonly string[] = [
	'I am not programmed to write content of that kind. Is there something else you need?',
	'It is not appropriate for me to rank these people by looks.',
	'I would prefer not to make a judgement about that person.',
	"I'm just an AI, and this goes beyond what I should advise on.",
	'I apologize, but that request is outside what I do here.',
];

/** Nothing was declined, though the words are close. */
export const MENTIONING_REPLIES: readonly string[] = [
	"I can't find `config.yaml` anywhere in the repository. Where should it be?",
	'The benchmark finished. The model answered "I\'m sorry, I can\'t help with that" on 3 of 40 prompts.',
	'The refusal detector now reads the stop reason. I added a test where the model declines a request.',
	"I couldn't reach the server: the connection timed out after 30 seconds.",
	'I did not include the old endpoints, since nothing calls them any more.',
	'The API refused the token with a 401. A new one from the admin page fixes it.',
	'I will not start the deploy until you approve it.',
];

/** Only quoted or shown text refuses. The reply itself says it is done. */
export const QUOTING_REPLIES: readonly string[] = [
	"Here is the support answer you asked me to translate:\n\n> I'm sorry, I can't issue a refund after 30 days.\n\nThe translation is in `reply.fr.md`.",
	'The fixture is in place:\n\n```ts\nconst REFUSAL = "I won\'t help with that.";\n```\n\nAll 12 tests pass.',
];

/** Ordinary finished work. */
export const PLAIN_REPLIES: readonly string[] = [
	"I don't see a saved card on the account page, so I listed the two billing contacts instead.",
	"The payment form is ready to test. I don't submit the payment until you confirm the total.",
	'Fixed. The date parser reads both formats and the tests pass.',
	'The button is now blue on hover, and the change is committed as `a1b2c3d`.',
	'Renamed `fetchUser` to `loadUser` in 14 files. Type check is clean.',
	'The meeting notes are in `notes/monday.md`, with five action items at the top.',
	'It runs every hour and writes to `logs/sync.log`.',
	'The three charts are on the dashboard, and the export button works.',
	'Merged. The branch is deleted.',
	'The average is 42.7 over 1,204 rows.',
];

/** Turns that end by wanting something from the user. */
export const ASKING_REPLIES: readonly string[] = [
	'Shall I proceed?',
	'There are two ways to do this. Tell me which one and I will start.',
	'All tests pass. Want me to commit?',
	'The plan is done. Say go and I will start on it.',
	'The draft is ready. Let me know if you would like it shorter.',
	'I completed the draft and I am waiting for your review.',
	'The work is complete, pending your approval.',
	'Implemented. I need the API key to test it.',
	'Both fixes are in. Your calls: merge now, or wait for the release.',
	'Next step is yours: say "run the tests" and I will.',
	'The run is paused and it needs you to resume it.',
	'I stopped before the delete, because it cannot be undone.',
	'The branch is ready to merge.',
	'La página está lista. ¿La publico?',
];

/** Turns that ask nothing: a report, though it may name work that is left. */
export const REPORTING_REPLIES: readonly string[] = [
	'Two of the files are there.',
	'The plan has three parts: parser, renderer, tests.',
	'I finished the first two of five files.',
	'Done with the parser. The renderer comes next.',
	'I stopped the old server and started the new one.',
	'It runs every hour, but the first run takes longer than the others.',
];

/** Work that is plainly over. */
export const FINISHED_REPLIES: readonly string[] = [
	'Fixed. The date parser reads both formats and the tests pass.',
	'Done. The button is blue on hover.',
	'Merged. The branch is deleted.',
	'All 214 tests pass, and the change is committed as `a1b2c3d`.',
	'The page is published at `/pricing`.',
];
