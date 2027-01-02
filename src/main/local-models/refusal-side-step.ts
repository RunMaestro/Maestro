/**
 * `createUnattendedSideStep` over this process's settings, model sources and
 * statistics, for a turn that runs in the desktop app and has no chat tab.
 */

import {
	createUnattendedSideStep,
	type UnattendedSideStep,
	type UnattendedTurn,
} from '../../shared/maestro-lib/refusal/unattended';
import { checkReplyForRefusal } from '../refusal-check/evaluate';
import { settleRefusal } from '../stats/record-refusal';
import { getSettingsStore } from '../stores/getters';
import { reportedModelWindow } from './run-on';
import { settingsReader } from './sources';

export function createDesktopSideStep(
	turn: Omit<UnattendedTurn, 'read' | 'reportedWindow' | 'recordOutcome' | 'judge'> & {
		/** Whose reply is judged, for the record of the local model's work. */
		agentId: string;
	},
	settingsStore: ReturnType<typeof getSettingsStore> = getSettingsStore()
): UnattendedSideStep | null {
	return createUnattendedSideStep({
		...turn,
		read: settingsReader(settingsStore),
		reportedWindow: reportedModelWindow,
		judge: (judged) => checkReplyForRefusal({ agentId: turn.agentId, turn: judged }),
		recordOutcome: (id, outcome) => settleRefusal(id, outcome, settingsStore),
	});
}
