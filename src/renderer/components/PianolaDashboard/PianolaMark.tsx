/**
 * Says on a message that Pianola sent it, and why. The person can always tell their
 * own words from Pianola's.
 */

import { useState } from 'react';
import type { Theme } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { usePianolaFeedStore } from './usePianolaFeed';

const NO_REASON = 'It belongs to a task of a plan.';

export function PianolaMark({ decisionId, theme }: { decisionId: string; theme: Theme }) {
	const known = usePianolaFeedStore((state) =>
		state.decisions.find((record) => record.id === decisionId)
	);
	const [reason, setReason] = useState<string | null>(null);
	const open = (): void => {
		if (reason) {
			setReason(null);
			return;
		}
		if (known) {
			setReason(known.drive?.reason || known.decision.reason);
			return;
		}
		// The feed only runs while a Pianola surface is open, and keeps the newest.
		window.maestro.pianola.getDecisions().then(
			(records) => {
				const record = records.find((entry) => entry.id === decisionId);
				setReason(record?.drive?.reason || record?.decision.reason || NO_REASON);
			},
			(error: unknown) => setReason(ipcErrorMessage(error))
		);
	};
	return (
		<div data-pianola-mark className="mb-1 text-xs" style={{ color: theme.colors.textDim }}>
			<button
				type="button"
				className="underline-offset-2 hover:underline focus-visible:underline"
				aria-expanded={reason !== null}
				title="Why did Pianola send this?"
				onClick={open}
			>
				Pianola
			</button>
			{reason && <span>. {reason}</span>}
		</div>
	);
}
