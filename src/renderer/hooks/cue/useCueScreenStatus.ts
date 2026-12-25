/**
 * useCueScreenStatus - which prompt-injection screen Cue puts outside text
 * through now, as the main process resolves it (`readCueScreenStatus`).
 *
 * It asks on mount and whenever `revision` changes. The caller builds the
 * revision from what it can see the answer depend on (the task's assignment).
 */

import { useEffect, useState } from 'react';
import type { CueScreenStatus } from '../../../shared/cue/screen-status';
import { ipcErrorMessage } from '../../../shared/serializeError';

export interface CueScreenStatusState {
	/** Null until the first answer lands. */
	status: CueScreenStatus | null;
	/** Set when the read itself failed. */
	error: string | null;
}

const LOADING: CueScreenStatusState = { status: null, error: null };

export function useCueScreenStatus(revision: string): CueScreenStatusState {
	const [state, setState] = useState<CueScreenStatusState>(LOADING);
	useEffect(() => {
		let stale = false;
		window.maestro.cue.getScreenStatus().then(
			(status) => {
				if (!stale) setState({ status, error: null });
			},
			(caught) => {
				if (!stale) setState({ status: null, error: ipcErrorMessage(caught) });
			}
		);
		return () => {
			stale = true;
		};
	}, [revision]);
	return state;
}
