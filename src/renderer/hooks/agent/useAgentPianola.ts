/** The Pianola part of an agent's settings form: read when it opens, saved with the form. */

import { useCallback, useEffect, useState } from 'react';
import {
	readAgentPianola,
	saveAgentPianola,
	type AgentPianola,
} from '../../services/pianolaAgentSwitch';
import { selectSessionById, useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Session } from '../../types';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';

export interface AgentPianolaForm {
	/** Pianola is switched on and has this choice for the agent. A worktree goes with its parent. */
	offered: boolean;
	/** Null until it is known. */
	value: AgentPianola | null;
	setValue: (value: AgentPianola) => void;
	error: string;
	/** False when the change did not reach Pianola; `error` says why. */
	save: () => Promise<boolean>;
}

export function useAgentPianola(agent: Session | null, isOpen: boolean): AgentPianolaForm {
	const [was, setWas] = useState<AgentPianola | null>(null);
	const [value, setValue] = useState<AgentPianola | null>(null);
	const [error, setError] = useState('');
	const enabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const offered = enabled && !!agent && !agent.isPianola && !agent.parentSessionId;
	const id = offered && isOpen ? agent.id : null;

	useEffect(() => {
		setWas(null);
		setValue(null);
		setError('');
		const current = id && selectSessionById(id)(useSessionStore.getState());
		if (!current) return;
		let stale = false;
		readAgentPianola(current).then(
			(read) => {
				if (stale) return;
				setWas(read);
				setValue(read);
			},
			(cause: unknown) => {
				if (!stale) setError(`Pianola could not be asked: ${ipcErrorMessage(cause)}`);
			}
		);
		return () => {
			stale = true;
		};
	}, [id]);

	const save = useCallback(async () => {
		// Read again: the form may just have given the agent another provider or model.
		const current = id && selectSessionById(id)(useSessionStore.getState());
		if (!current || !was || !value) return true;
		setError('');
		try {
			await saveAgentPianola(current, was, value);
			return true;
		} catch (cause) {
			setError(ipcErrorMessage(cause));
			return false;
		}
	}, [id, was, value]);

	return { offered, value, setValue, error, save };
}
