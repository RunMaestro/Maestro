/** The one button: all of Maestro, except what was left out. */

import { useState, type ReactNode } from 'react';
import { everythingSelection } from '../../../shared/pianola/pianola-everything';
import { useSessionStore } from '../../stores/sessionStore';
import { PnlButton } from './controls';
import type { InstructionsState } from './Instructions';
import type { PianolaSupervisorState, SaveRefusal } from './usePianolaSupervisor';
import { explainWatchRefusal } from './watch';

export function useKeepMoving(
	supervisor: PianolaSupervisorState,
	instructions: InstructionsState,
	onStarted?: () => void
): {
	start: (options: { drive: boolean; words?: string }) => Promise<boolean>;
	busy: boolean;
	/** Why it did not start, in words. */
	refusal: string | null;
	/** Set while a watch from the command line stands in the way. */
	blocking: ReactNode;
} {
	const pianolaId = useSessionStore((state) => state.sessions.find((s) => s.isPianola)?.id ?? '');
	const [busy, setBusy] = useState(false);
	const [refused, setRefused] = useState<SaveRefusal | null>(null);
	const [last, setLast] = useState<{ drive: boolean; words?: string }>({ drive: true });

	const start = async (options: { drive: boolean; words?: string }): Promise<boolean> => {
		setBusy(true);
		setRefused(null);
		setLast(options);
		try {
			// The words come first: nothing may be decided by an older text.
			if (options.words !== undefined && !(await instructions.save('everything', options.words)))
				return false;
			const refusalResult = await supervisor.saveScope({
				kind: 'watch-scope',
				enabled: true,
				managerAgentId: pianolaId,
				...(options.drive ? { drive: true } : { onlyWatch: true }),
				selection: everythingSelection(),
			});
			setRefused(refusalResult);
			if (refusalResult === null) {
				onStarted?.();
				return true;
			}
			return false;
		} finally {
			setBusy(false);
		}
	};
	const inTheWay = supervisor.watched.filter((row) => refused?.blockedBy.includes(row.targetId));
	return {
		start,
		busy,
		refusal: refused
			? `${inTheWay.map((row) => row.agentName).join(', ')} ${explainWatchRefusal(refused.reason)}`.trim()
			: null,
		blocking: inTheWay.length > 0 && (
			<PnlButton
				disabled={busy}
				onClick={() =>
					void (async () => {
						for (const row of inTheWay) await supervisor.unwatch(row.targetId);
						await start(last);
					})()
				}
			>
				Stop that watch and start
			</PnlButton>
		),
	};
}
