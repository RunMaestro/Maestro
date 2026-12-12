/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../helpers/mockTheme';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useCrewStore } from '../../../renderer/stores/crewStore';
import { clearCrewWorkspaceHashCache } from '../../../renderer/utils/crewWorkspaceHash';
import { PromptComposerModal } from '../../../renderer/components/PromptComposerModal';

function makeValidDraft(workspaceHash: string) {
	return {
		presetId: 'core-build' as const,
		personas: ['propellerhead', 'neckbeard'],
		autonomy: 'critical-only' as const,
		verificationMode: 'full_3_gate_flashmob' as const,
		expectedWaves: 1,
		targetMode: 'composer' as const,
		weightEstimate: {
			label: 'Estimated Relative Weight',
			relativeWeight: 2.1,
			weightTier: 'moderate' as const,
			confidence: 'heuristic_prior' as const,
			verificationMode: 'full_3_gate_flashmob' as const,
			verificationMultiplier: 1.35,
			expectedWaves: 1,
			waveMultiplier: 1.0,
			historicalMedianTokensPerSlice: null,
			personas: [],
			historicalCostBandNote: null,
			disclaimer: 'Prior estimate.',
		},
		preamble: '[CREW-DRAFT preset=core-build personas=propellerhead,neckbeard]',
		workspaceHash,
		generatedAtMs: Date.now(),
	};
}

describe('PromptComposerModal and InputArea Crew workspace identity', () => {
	const origEncore = useSettingsStore.getState().encoreFeatures;

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: origEncore });
		useCrewStore.setState({ activeDraft: null });
		clearCrewWorkspaceHashCache();
	});

	it('InputArea does not reuse a cached Crew task workspace hash by session.id after cwd changes', () => {
		const inputAreaSource = fs.readFileSync(
			path.resolve(process.cwd(), 'src/renderer/components/InputArea/InputArea.tsx'),
			'utf8'
		);
		expect(inputAreaSource).not.toContain('task.maestroSessionId === session.id');
		expect(inputAreaSource).toContain('useResolvedCrewWorkspaceHash');
		expect(inputAreaSource).toContain('workspaceHash={composerWorkspaceHash}');
		expect(inputAreaSource).toContain('workspaceScopeKey={composerWorkspaceScopeKey}');
	});

	it('waits for pending canonical workspace hash resolution instead of silently discarding a valid matching draft', async () => {
		const origMaestro = (window as unknown as { maestro?: unknown }).maestro;
		let resolveHostHash: ((val: { workspaceHash: string }) => void) | null = null;
		const getDiffAttribution = vi.fn(
			() =>
				new Promise<{ workspaceHash: string }>((resolve) => {
					resolveHostHash = resolve;
				})
		);

		try {
			clearCrewWorkspaceHashCache();
			useSettingsStore.setState({
				encoreFeatures: { ...origEncore, crew: true },
			});
			(window as unknown as { maestro: unknown }).maestro = {
				...(typeof origMaestro === 'object' && origMaestro ? origMaestro : {}),
				crew: { getDiffAttribution },
			};

			const canonicalHash = 'a1b2c3d4e5f60718';
			useCrewStore.setState({ activeDraft: makeValidDraft(canonicalHash) });

			const onSend = vi.fn();
			const onClose = vi.fn();
			const onSubmit = vi.fn();

			render(
				<LayerStackProvider>
					<PromptComposerModal
						isOpen={true}
						onClose={onClose}
						theme={mockTheme}
						initialValue="Ship this cleanly"
						onSubmit={onSubmit}
						onSend={onSend}
						activeSession={
							{
								id: 'sess-symlink-modal',
								name: 'Symlink Agent',
								cwd: '/tmp/symlink-modal-repo',
								projectRoot: '/tmp/symlink-modal-repo',
								aiTabs: [],
								fileTree: [],
							} as never
						}
					/>
				</LayerStackProvider>
			);

			// Click Send while canonical workspace hash is still pending
			fireEvent.click(screen.getByRole('button', { name: /Send/i }));

			// Draft must NOT be cleared and onSend must wait until hash resolves
			expect(useCrewStore.getState().activeDraft?.workspaceHash).toBe(canonicalHash);
			expect(onSend).not.toHaveBeenCalled();

			// Resolve canonical host hash matching the draft
			await act(async () => {
				resolveHostHash?.({ workspaceHash: canonicalHash });
			});

			await waitFor(() => {
				expect(onSend).toHaveBeenCalledWith('Ship this cleanly');
				expect(onClose).toHaveBeenCalledTimes(1);
			});
			// Valid matching draft MUST still be intact for processInput to consume
			expect(useCrewStore.getState().activeDraft?.workspaceHash).toBe(canonicalHash);
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origMaestro;
		}
	});

	it('clears a genuinely mismatched draft after canonical hash resolution completes', async () => {
		const origMaestro = (window as unknown as { maestro?: unknown }).maestro;
		let resolveHostHash: ((val: { workspaceHash: string }) => void) | null = null;
		const getDiffAttribution = vi.fn(
			() =>
				new Promise<{ workspaceHash: string }>((resolve) => {
					resolveHostHash = resolve;
				})
		);

		try {
			clearCrewWorkspaceHashCache();
			useSettingsStore.setState({
				encoreFeatures: { ...origEncore, crew: true },
			});
			(window as unknown as { maestro: unknown }).maestro = {
				...(typeof origMaestro === 'object' && origMaestro ? origMaestro : {}),
				crew: { getDiffAttribution },
			};

			useCrewStore.setState({ activeDraft: makeValidDraft('1111222233334444') });

			const onSend = vi.fn();
			const onClose = vi.fn();
			const onSubmit = vi.fn();

			render(
				<LayerStackProvider>
					<PromptComposerModal
						isOpen={true}
						onClose={onClose}
						theme={mockTheme}
						initialValue="Send to workspace B"
						onSubmit={onSubmit}
						onSend={onSend}
						activeSession={
							{
								id: 'sess-mismatch-modal',
								name: 'Workspace B Agent',
								cwd: '/tmp/workspace-b-modal',
								projectRoot: '/tmp/workspace-b-modal',
								aiTabs: [],
								fileTree: [],
							} as never
						}
					/>
				</LayerStackProvider>
			);

			fireEvent.click(screen.getByRole('button', { name: /Send/i }));
			expect(onSend).not.toHaveBeenCalled();

			await act(async () => {
				resolveHostHash?.({ workspaceHash: '9999888877776666' });
			});

			await waitFor(() => {
				expect(onSend).toHaveBeenCalledWith('Send to workspace B');
				expect(onClose).toHaveBeenCalledTimes(1);
			});
			expect(useCrewStore.getState().activeDraft).toBeNull();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origMaestro;
		}
	});
});
