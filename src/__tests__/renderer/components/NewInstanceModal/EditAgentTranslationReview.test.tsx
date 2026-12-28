/**
 * A held message's Review Translation button (and the "needs review" toast) opens Edit Agent as
 * the context translation review: the reasons, the plan and its warnings, and one control that
 * translates the tab and releases the held message. It once opened the plain settings form with
 * the review folded into the Harness picker, warnings hidden and a "Save Changes" button.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { EditAgentModal } from '../../../../renderer/components/NewInstanceModal/EditAgentModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { dispatchToastClickAction } from '../../../../renderer/services/toastClickActions';
import { selectModalData, useModalStore } from '../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { QueuedItem } from '../../../../renderer/types';
import type {
	TranslationPlan,
	TranslationReport,
	TranslationRequest,
} from '../../../../shared/maestro-lib/translation/types';
import { TRANSLATION_HOLD_REASON_MAX_CHARS } from '../../../../shared/maestro-lib/translation/limitations';
import { createMockSessionWithTab } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';
import { resetStores } from '../../../helpers/resetStores';

const HOLD_REASON =
	'Review context translation before sending this message. uncertified-payload: Native acceptance evidence does not cover selected payload classes: image.';

const plan = {
	schemaVersion: 1,
	id: 'plan-1',
	agentId: 'agent',
	tabId: 'tab-1',
	source: { provider: 'codex', version: '1' },
	destination: { provider: 'claude-code', version: '2' },
	scope: { kind: 'tab' },
	status: 'ready',
	verification: 'unverified',
	limitations: [
		{
			code: 'uncertified-payload',
			severity: 'warning',
			message: 'Native acceptance evidence does not cover selected payload classes: image.',
		},
		{
			code: 'uncertified-payload',
			severity: 'warning',
			message: 'Native acceptance evidence does not cover selected payload classes: image.',
		},
		{ code: 'tools', severity: 'info', message: 'Tool output is kept as context.' },
	],
	tabs: [{ tabId: 'tab-1', sourceSessionId: 'codex-1', records: 12, newRecords: 12 }],
	counts: { records: 12, messages: 4, artifacts: 0, bytes: 100 },
	fingerprint: 'fp',
} as unknown as TranslationPlan;

const heldItem = {
	id: 'held',
	tabId: 'tab-1',
	type: 'message',
	text: 'continue',
	timestamp: 1,
	translationHold: { provider: 'claude-code', reason: HOLD_REASON },
} as QueuedItem;

const agent = createMockSessionWithTab(
	{ id: 'agent', name: 'Maestro', toolType: 'claude-code', executionQueue: [heldItem] },
	{ name: 'Refactor', providerSessions: { codex: { agentSessionId: 'codex-1' } } as never }
);

let translateProvider: Mock<(request: TranslationRequest) => Promise<TranslationReport>>;

function renderReview(onClose = vi.fn()) {
	act(() => {
		dispatchToastClickAction({
			kind: 'review-translation',
			sessionId: 'agent',
			tabId: 'tab-1',
			provider: 'claude-code',
		});
	});
	const data = selectModalData('editAgent')(useModalStore.getState());
	render(
		<LayerStackProvider>
			<EditAgentModal
				isOpen={useModalStore.getState().isOpen('editAgent')}
				onClose={onClose}
				onSave={vi.fn()}
				theme={mockTheme}
				session={data!.session}
				existingSessions={[agent]}
			/>
		</LayerStackProvider>
	);
	return onClose;
}

beforeEach(() => {
	resetStores(useSessionStore, useModalStore);
	useSessionStore.setState({ sessions: [agent] });
	translateProvider = vi.fn(
		async (request: TranslationRequest): Promise<TranslationReport> =>
			request.action === 'apply'
				? ({
						success: true,
						plan,
						result: {
							success: true,
							state: 'committed',
							plan,
							mappings: [
								{
									tabId: 'tab-1',
									sourceSessionId: 'codex-1',
									destinationSessionId: 'claude-1',
									artifacts: [],
									lineage: {},
								},
							],
						},
					} as TranslationReport)
				: { success: true, plan }
	);
	(window.maestro.agents as unknown as Record<string, unknown>).translateProvider =
		translateProvider;
});

afterEach(() => {
	delete (window.maestro.agents as unknown as Record<string, unknown>).translateProvider;
});

describe('Edit Agent as the context translation review', () => {
	it('shows why the message is held and every warning, with no settings tabs beside it', async () => {
		renderReview();

		const review = await screen.findByRole('region', { name: 'Context translation review' });
		expect(
			screen.getByRole('dialog', { name: 'Review Context Translation: Maestro' })
		).toBeInTheDocument();
		expect(screen.queryByRole('tab')).not.toBeInTheDocument();
		expect(review).toHaveTextContent(
			'must be carried over to Claude Code before its held message can send'
		);
		expect(screen.getByText(HOLD_REASON)).toBeInTheDocument();
		// The plan names the source once it loads; its repeated warning is listed once.
		expect(await screen.findByText(/The Codex conversation in tab "Refactor"/)).toBeInTheDocument();
		expect(
			screen.getAllByText(
				'Native acceptance evidence does not cover selected payload classes: image.'
			)
		).toHaveLength(1);
		expect(screen.getByText('Tool output is kept as context.')).toBeInTheDocument();
		expect(screen.getByText('Ready to translate.')).toBeInTheDocument();
		expect(translateProvider).toHaveBeenCalledWith(
			expect.objectContaining({ action: 'plan', destination: 'claude-code', tabId: 'tab-1' })
		);
	});

	it('bounds an oversized reason an older build stored', async () => {
		const stored = {
			...heldItem,
			translationHold: { provider: 'claude-code', reason: 'unreadable '.repeat(80_000) },
		} as QueuedItem;
		useSessionStore.setState({ sessions: [{ ...agent, executionQueue: [stored] }] });
		renderReview();
		expect((await screen.findByText(/^unreadable /)).textContent?.length).toBeLessThanOrEqual(
			TRANSLATION_HOLD_REASON_MAX_CHARS
		);
	});

	it('translates the tab once its warnings are accepted and releases the held message', async () => {
		const onClose = renderReview();
		await screen.findByText('Ready to translate.');
		const send = screen.getByRole('button', { name: 'Translate and Send' });
		expect(send).toBeDisabled();

		fireEvent.click(screen.getByLabelText('Allow experimental carry-over'));
		expect(send).toBeEnabled();
		await act(async () => {
			fireEvent.click(send);
		});

		await waitFor(() => expect(onClose).toHaveBeenCalled(), { interval: 5 });
		expect(translateProvider).toHaveBeenLastCalledWith(
			expect.objectContaining({
				action: 'apply',
				destination: 'claude-code',
				tabId: 'tab-1',
				planId: 'plan-1',
				acceptLimitations: true,
			})
		);
		const [queued] = useSessionStore.getState().sessions[0].executionQueue ?? [];
		expect(queued.id).toBe('held');
		expect(queued.translationHold).toBeUndefined();
		expect(queued.paused).toBe(false);
	});

	describe('when nothing converts the conversation', () => {
		beforeEach(() => {
			useSessionStore.setState({
				sessions: [
					{
						...agent,
						executionQueue: [
							{
								...heldItem,
								translationHold: { provider: 'claude-code', reason: 'choose', unsupported: true },
							},
						],
					},
				],
			});
			translateProvider.mockResolvedValue({
				success: true,
				plan: {
					...plan,
					status: 'blocked',
					limitations: [
						{ code: 'unsupported-direction', severity: 'block', message: 'No contract.' },
					],
				},
			});
		});

		it('offers a choice with a working button, not a blocked plan', async () => {
			renderReview();
			expect(
				await screen.findByRole('radiogroup', { name: 'How this tab continues' })
			).toBeInTheDocument();
			expect(screen.getByRole('radio', { name: /Carry the transcript/ })).toBeChecked();
			expect(screen.queryByText('Translation blocked.')).not.toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Continue and Send' })).toBeEnabled();
		});

		it('releases the held message with the answer the user picked', async () => {
			const onClose = renderReview();
			fireEvent.click(await screen.findByRole('radio', { name: /Start fresh/ }));
			await act(async () => {
				fireEvent.click(screen.getByRole('button', { name: 'Continue and Send' }));
			});
			expect(onClose).toHaveBeenCalled();
			const [session] = useSessionStore.getState().sessions;
			expect(session.executionQueue[0].translationHold).toBeUndefined();
			expect(session.aiTabs[0].translationDeclinedFor).toBe('claude-code');
			expect(session.aiTabs[0].pendingProviderHandoff).toBeUndefined();
			expect(translateProvider).not.toHaveBeenCalledWith(
				expect.objectContaining({ action: 'apply' })
			);
		});
	});

	it('names the failure when no plan can be made', async () => {
		translateProvider.mockResolvedValue({
			success: false,
			error: 'Selected native session missing for tab tab-1',
		});
		renderReview();

		expect(
			await screen.findByText('Selected native session missing for tab tab-1')
		).toBeInTheDocument();
		expect(screen.getByText('Translation blocked.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Translate and Send' })).toBeDisabled();
	});
});
