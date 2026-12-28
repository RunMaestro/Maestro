import { describe, expect, it } from 'vitest';
import { INDEX_TO_STEP, STEP_INDEX } from '../../../../../renderer/components/Wizard/WizardContext';
import {
	initialState,
	wizardReducer,
} from '../../../../../renderer/components/Wizard/WizardContext/reducer';
import {
	getNextStep,
	getPreviousStep,
} from '../../../../../renderer/components/Wizard/WizardContext/navigation';

describe('WizardContext reducer internals', () => {
	it('moves through wizard steps using the canonical step maps', () => {
		expect(getNextStep('agent-selection')).toBe('directory-selection');
		expect(getNextStep('phase-review')).toBeNull();
		expect(getPreviousStep('phase-review')).toBe('preparing-plan');
		expect(getPreviousStep('agent-selection')).toBeNull();

		for (const [step, index] of Object.entries(STEP_INDEX)) {
			expect(INDEX_TO_STEP[index]).toBe(step);
		}
	});

	it('resets, restores, and preserves SSH remote config through actions', () => {
		const withRemote = wizardReducer(initialState, {
			type: 'SET_SESSION_SSH_REMOTE_CONFIG',
			config: { enabled: true, remoteId: 'remote-1' },
		});

		expect(withRemote.sessionSshRemoteConfig).toEqual({ enabled: true, remoteId: 'remote-1' });

		const restored = wizardReducer(withRemote, {
			type: 'RESTORE_STATE',
			state: {
				currentStep: 'conversation',
				agentName: 'Restored',
			},
		});

		expect(restored.currentStep).toBe('conversation');
		expect(restored.agentName).toBe('Restored');
		expect(restored.sessionSshRemoteConfig).toEqual({ enabled: true, remoteId: 'remote-1' });

		expect(wizardReducer(restored, { type: 'RESET_WIZARD' })).toEqual(initialState);
	});

	it('never hands the command of an ACP agent to another provider, nor the other way round', () => {
		const command = {
			customPath: 'gemini',
			customArgs: '--acp',
			customEnvVars: { A: '1' },
			acpPresetId: 'gemini-cli' as const,
		};
		const cleared = {
			customPath: undefined,
			customArgs: undefined,
			customEnvVars: undefined,
			acpPresetId: undefined,
		};
		const acp = { ...initialState, selectedAgent: 'acp' as const, ...command };
		expect(wizardReducer(acp, { type: 'SET_SELECTED_AGENT', agent: 'codex' })).toMatchObject(
			cleared
		);
		expect(wizardReducer(acp, { type: 'SET_SELECTED_AGENT', agent: 'acp' })).toMatchObject(command);

		const codex = { ...initialState, selectedAgent: 'codex' as const, customPath: '/bin/codex' };
		expect(wizardReducer(codex, { type: 'SET_SELECTED_AGENT', agent: 'acp' })).toMatchObject(
			cleared
		);
		expect(
			wizardReducer(codex, { type: 'SET_SELECTED_AGENT', agent: 'claude-code' }).customPath
		).toBe('/bin/codex');
	});

	it('toggles crewCompatible via SET_CREW_COMPATIBLE and resets to false', () => {
		expect(initialState.crewCompatible).toBe(false);

		const enabled = wizardReducer(initialState, {
			type: 'SET_CREW_COMPATIBLE',
			crewCompatible: true,
		});
		expect(enabled.crewCompatible).toBe(true);

		const disabled = wizardReducer(enabled, {
			type: 'SET_CREW_COMPATIBLE',
			crewCompatible: false,
		});
		expect(disabled.crewCompatible).toBe(false);

		expect(wizardReducer(enabled, { type: 'RESET_WIZARD' }).crewCompatible).toBe(false);
	});
});
