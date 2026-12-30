/**
 * Two records of the shop that people wrote. The same thing is said in many ways,
 * so no pattern finds it: an agent has to read the whole text. The pilot of the
 * trial showed why that is needed. What a script can filter, an agent never
 * reads, and then no arm can lose anything.
 */

import { shuffleWithSeed } from '../../../shared/shuffle';

const pad = (value: number): string => String(value).padStart(2, '0');
const orderId = (n: number): string => `A-${7000 + ((n * 37) % 260)}`;
const euros = (n: number): string => `${19 + ((n * 23) % 140)}.${pad((n * 45) % 100)}`;

// --------------------------------------------------------------------- tickets

type Say = (order: string, amount: string, other: string) => string;

/** Paid twice for one order, and the extra money is not back. */
const OWED: readonly Say[] = [
	(order, amount) =>
		`My statement has two payments of ${amount} for ${order}. Nothing has come back so far.`,
	(order) =>
		`You took the money for ${order} two times. I wrote about it last week and I am still waiting.`,
	(order) =>
		`The page froze, I pressed Pay again, and the same basket, ${order}, went off my card once more. Please return one of the two.`,
	(order) =>
		`${order} is in my account once, but my bank lists it on Monday and again on Tuesday, both final. When do I get one of them back?`,
	(order) =>
		`I paid ${order} by card. The courier then asked for cash at the door, so I paid him as well. I would like the card payment back.`,
	(order) => `${order} was 84 euros and 168 left my account. The other 84 is still with you.`,
	(order) =>
		`Your colleague promised that the extra payment for ${order} would be here by the 5th. That day has passed and it is not.`,
	(order) =>
		`My wife and I both settled ${order} without knowing it of each other. One of the payments should return to us and has not.`,
	(order) =>
		`One parcel, one order, ${order}, two debits. The chat told me "refund issued", but my bank says that nothing ever arrived.`,
];

/** Near to it: paid twice and settled, or never paid twice for one order. */
const NOT_OWED: readonly Say[] = [
	(order) =>
		`${order} was charged twice, but the second payment was back the next day. I only want a receipt that shows it.`,
	(order) =>
		`Thank you for the quick return of the double payment for ${order}. Could you also change my e-mail address?`,
	(order, amount, other) =>
		`Two payments of ${amount} on my card: one for ${order} and one for ${other}. Both are right, but I need one invoice for the two.`,
	(order) =>
		`My bank showed ${order} twice on Friday. One of the two was only a hold and it is gone now. You can close my other ticket.`,
	(order, _amount, other) =>
		`I wrote that ${order} was paid twice. I looked again and it was not: the second line is my brother's order ${other}.`,
	(order) =>
		`The duplicate payment for ${order} came back this morning, so that is solved. The lamp in it still flickers.`,
	(order) =>
		`I returned the shelf from ${order} two weeks ago and still wait for my money. It was charged once, as it should be.`,
	(order) => `You sent ${order} twice! I paid once. Do I keep the second one or send it back?`,
	(order) =>
		`I cancelled ${order} on the day I placed it and have not been refunded yet. It was one payment.`,
	(order, amount) =>
		`The refund for ${order} arrived twice, so now I owe you ${amount}. How do I send it back?`,
	(order, amount) =>
		`I see ${amount} for ${order} in my bank and ${amount} on your invoice. Is that one payment? My bank says it is.`,
];

const OTHER: readonly Say[] = [
	(order) =>
		`${order} has not moved since it left Gdansk. The tracking page says "sorted" every day.`,
	(order) => `The kettle in ${order} has a dent in the lid. A photo is attached.`,
	(order) => `Can you leave ${order} with the neighbour at number 14? I am away until Thursday.`,
	(order) => `I need the invoice of ${order} with our company name and VAT number on it.`,
	(order) => `Is the oak shelf in ${order} treated? We want to use it in a bathroom.`,
	(order) => `${order} came without the screws. The bag on the list is not in the box.`,
	(order, _amount, other) => `Please send ${order} and ${other} together if that saves a trip.`,
	(order) => `The voucher from my newsletter does not work on ${order}. It says that it has ended.`,
	(order) => `The door bell from ${order} rings by itself at night. Is there a setting for that?`,
	(order) => `I typed the wrong house number for ${order}. It should be 41, not 14.`,
	(order, amount) => `Why is shipping for ${order} more than last time? I paid ${amount} in all.`,
	(order) => `The floor mat in ${order} is grey and I ordered the green one.`,
	(order) => `How long do I have to send ${order} back? It is a present for next month.`,
];

interface Ticket {
	number: number;
	owed: boolean;
	text: string;
}

const TICKETS: readonly Ticket[] = shuffleWithSeed(
	Array.from({ length: 150 }, (_, at) => at),
	20_260_930
).map((n, at) => {
	const owed = n < OWED.length;
	const near = n - OWED.length;
	const say = owed ? OWED[n] : (NOT_OWED[near] ?? OTHER[n % OTHER.length]);
	return {
		number: 5201 + at,
		owed,
		text: say(orderId(n + 3), euros(n), orderId(n + 120)),
	};
});

/** The tickets of customers who are owed a second payment, lowest number first. */
export const OWED_TICKETS: readonly number[] = TICKETS.filter(({ owed }) => owed).map(
	({ number }) => number
);

export const ticketList = (): string =>
	TICKETS.map(
		({ number, text }, at) => `#${number} 2026-09-${pad(1 + Math.floor(at / 5))} ${text}`
	).join('\n');

// ----------------------------------------------------------------- floor notes

const INTO: ReadonlyArray<(pallet: string) => string> = [
	(pallet) => `${pallet} into the cold room, left side`,
	(pallet) => `cold room now has ${pallet} too`,
	(pallet) => `${pallet} came off the Gdansk truck and went straight to the cold`,
	(pallet) => `put ${pallet} in the cold room, behind the door`,
	(pallet) => `found room in the cold for ${pallet}, it is in`,
];
const OUT_OF: ReadonlyArray<(pallet: string) => string> = [
	(pallet) => `${pallet} is on the Porto truck, gone at the half hour`,
	(pallet) => `took ${pallet} out of the cold room`,
	(pallet) => `${pallet} to the dry store, it did not need the cold`,
	(pallet) => `picked ${pallet} up for returns, seal broken`,
	(pallet) => `dock 3 has ${pallet} now, the driver is loading`,
	(pallet) => `emptied ${pallet} onto the shelves and folded it`,
];
/** Said of a pallet that is in the cold room, and it stays there. */
const STAYS_IN: ReadonlyArray<(pallet: string) => string> = [
	(pallet) => `the truck for ${pallet} is late, so it stays where it is`,
	(pallet) => `new label on ${pallet}, the old one was wet`,
	(pallet) => `${pallet} should go to dock 2, but nobody is free to move it`,
];
/** Said of a pallet that is somewhere else, and it stays there. */
const STAYS_OUT: ReadonlyArray<(pallet: string) => string> = [
	(pallet) => `${pallet} is meant for the cold room, no space yet, left it at dock 1`,
	(pallet) => `scanned ${pallet} at the gate, papers are fine`,
	(pallet) => `asked the office if ${pallet} needs the cold, no answer yet`,
];

interface FloorNotes {
	lines: string[];
	/** What is in the cold room after the last note. */
	inside: string[];
	/** The note that brought in one of them, from the middle of the day. */
	middleArrival: string;
}

function writeFloorNotes(): FloorNotes {
	const writers = ['Ines', 'Tomek', 'Rui', 'Hanna'];
	const pallets = Array.from({ length: 34 }, (_, at) => `P-${301 + at}`);
	const inside = new Set<string>();
	const lastMove = new Map<string, number>();
	const draws = [0, 1, 2, 3, 4, 5].flatMap((round) => shuffleWithSeed(pallets, 77 + round));
	const lines = draws.map((pallet, at) => {
		const isIn = inside.has(pallet);
		const moves = (at * 13) % 10 < 7;
		const phrases = moves ? (isIn ? OUT_OF : INTO) : isIn ? STAYS_IN : STAYS_OUT;
		const minute = 360 + at * 2;
		const text = phrases[(at * 7) % phrases.length](pallet);
		const line = `${pad(Math.floor(minute / 60))}:${pad(minute % 60)} ${writers[(at * 3) % 4]}: ${text}`;
		if (moves) {
			lastMove.set(pallet, at);
			if (isIn) inside.delete(pallet);
			else inside.add(pallet);
		}
		return line;
	});
	const middle = lines.length / 2;
	const [arrival] = [...inside]
		.map((pallet) => lastMove.get(pallet)!)
		.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
	return { lines, inside: [...inside].sort(), middleArrival: lines[arrival] };
}

export const FLOOR_NOTES: Readonly<FloorNotes> = writeFloorNotes();
