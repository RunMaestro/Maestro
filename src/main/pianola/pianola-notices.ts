/**
 * Finished work, said once and not in a pile.
 *
 * The first piece is announced at once. What finishes in the minute after it goes into
 * one notice at the end of that minute, however many agents it was. What needs the
 * person never waits here.
 */

const QUIET_MS = 60_000;
/** Names that fit before the rest becomes a number. */
const NAMED = 3;

export interface FinishedWork {
	agentId: string;
	tabId: string;
	agentName: string;
	/** What was asked for, and what shows that it is done. */
	message: string;
}

export function describeFinished(work: readonly FinishedWork[]): {
	title: string;
	message: string;
} {
	if (work.length === 1) return { title: 'Finished', message: work[0].message };
	const names = [...new Set(work.map(({ agentName }) => agentName))];
	const more = names.length - NAMED;
	return {
		title: `${work.length} pieces of work finished`,
		message:
			more > 0
				? `${names.slice(0, NAMED).join(', ')} and ${more} more`
				: names.length > 1
					? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
					: names[0],
	};
}

export class FinishedNotices {
	private held: FinishedWork[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly tell: (work: readonly FinishedWork[]) => void) {}

	add(work: FinishedWork): void {
		if (this.timer) {
			this.held.push(work);
			return;
		}
		this.tell([work]);
		this.wait();
	}

	private wait(): void {
		this.timer = setTimeout(() => {
			this.timer = null;
			if (this.held.length === 0) return;
			const work = this.held;
			this.held = [];
			this.tell(work);
			this.wait();
		}, QUIET_MS);
		this.timer.unref?.();
	}
}
