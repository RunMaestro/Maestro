/**
 * The automatic "please proceed" after a deferred reply, driven through the
 * real ConversationScreen so the hooks run in the screen's own order.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
	WizardProvider,
	useWizard,
} from '../../../../../../renderer/components/Wizard/WizardContext';
import { ConversationScreen } from '../../../../../../renderer/components/Wizard/screens/ConversationScreen';
import { AUTO_CONTINUE_MESSAGE } from '../../../../../../renderer/components/Wizard/screens/ConversationScreen/utils/deferredResponse';
import { LayerStackProvider } from '../../../../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../../../../helpers/mockTheme';

const conversationMocks = vi.hoisted(() => ({
	startConversation: vi.fn().mockResolvedValue('wizard-session'),
	sendMessage: vi.fn(),
	endConversation: vi.fn(),
	isConversationActive: vi.fn().mockReturnValue(true),
	setModel: vi.fn(),
}));

vi.mock(
	'../../../../../../renderer/components/Wizard/services/conversationManager',
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import('../../../../../../renderer/components/Wizard/services/conversationManager')
		>()),
		conversationManager: conversationMocks,
	})
);

function reply(message: string) {
	return {
		structured: { confidence: 40, ready: false, message },
		rawText: message,
		parseSuccess: true,
	};
}

function ScreenAtConversation({
	existingDocsContinue = false,
	visit = 1,
}: {
	existingDocsContinue?: boolean;
	/** A new number leaves the screen and comes back to it. */
	visit?: number;
}) {
	const { goToStep, setSelectedAgent, setDirectoryPath, setExistingDocsChoice } = useWizard();
	const [showThinking, setShowThinking] = React.useState(false);
	React.useEffect(() => {
		setSelectedAgent('claude-code');
		setDirectoryPath('/valid/path');
		if (existingDocsContinue) {
			setExistingDocsChoice('continue');
		}
		goToStep('conversation');
	}, [goToStep, setSelectedAgent, setDirectoryPath, setExistingDocsChoice, existingDocsContinue]);
	return (
		<ConversationScreen
			key={visit}
			theme={mockTheme}
			showThinking={showThinking}
			setShowThinking={setShowThinking}
		/>
	);
}

describe('ConversationScreen automatic continuation', () => {
	it('sends the continuation itself after a deferred reply, leaving the composer empty', async () => {
		conversationMocks.sendMessage.mockReset();
		conversationMocks.sendMessage.mockImplementation(async (message, _history, callbacks) => {
			const response =
				message === AUTO_CONTINUE_MESSAGE
					? reply('Here is what I found.')
					: reply('Let me research this for you.');
			callbacks.onComplete?.({ success: true, response });
			return { success: true, response };
		});

		render(
			<LayerStackProvider>
				<WizardProvider>
					<ScreenAtConversation />
				</WizardProvider>
			</LayerStackProvider>
		);

		const textarea = screen.getByPlaceholderText('Describe your project...') as HTMLTextAreaElement;
		fireEvent.change(textarea, { target: { value: 'Build a dashboard' } });
		fireEvent.click(screen.getByRole('button', { name: /Send/i }));

		await waitFor(
			() =>
				expect(conversationMocks.sendMessage).toHaveBeenCalledWith(
					AUTO_CONTINUE_MESSAGE,
					expect.anything(),
					expect.anything(),
					expect.anything()
				),
			{ timeout: 3000 }
		);
		// Sent once, not parked in the composer for the user to send by hand.
		expect(
			conversationMocks.sendMessage.mock.calls.filter(([m]) => m === AUTO_CONTINUE_MESSAGE)
		).toHaveLength(1);
		await waitFor(() => expect(textarea.value).toBe(''));
	});

	it('re-triggers the opening turn when clicking Retry after an initial opening failure', async () => {
		conversationMocks.sendMessage.mockReset();
		let attempt = 0;
		conversationMocks.sendMessage.mockImplementation(async (_message, _history, callbacks) => {
			attempt += 1;
			if (attempt === 1) {
				callbacks.onError?.('Network timeout');
				return { success: false, error: 'Network timeout' };
			}
			const response = reply('Found your existing docs.');
			callbacks.onComplete?.({ success: true, response });
			return { success: true, response };
		});

		render(
			<LayerStackProvider>
				<WizardProvider>
					<ScreenAtConversation existingDocsContinue />
				</WizardProvider>
			</LayerStackProvider>
		);

		const retryButton = await screen.findByRole('button', { name: /Retry/i });
		expect(attempt).toBe(1);

		fireEvent.click(retryButton);

		expect(await screen.findByText('Found your existing docs.')).toBeInTheDocument();
		expect(attempt).toBe(2);
		// The prompt already carries the opening; the history must not repeat it.
		const [firstCall, retryCall] = conversationMocks.sendMessage.mock.calls;
		expect(retryCall[0]).toBe(firstCall[0]);
		expect(retryCall[1]).toEqual([]);
	});

	it('still offers to resend a failed opening after the screen was left and entered again', async () => {
		conversationMocks.sendMessage.mockReset();
		conversationMocks.sendMessage.mockResolvedValue({ success: false, error: 'Network timeout' });
		const screenAt = (visit: number) => (
			<LayerStackProvider>
				<WizardProvider>
					<ScreenAtConversation existingDocsContinue visit={visit} />
				</WizardProvider>
			</LayerStackProvider>
		);
		const { rerender } = render(screenAt(1));
		await screen.findByRole('button', { name: 'Retry' });

		rerender(screenAt(2));
		const retry = await screen.findByRole('button', { name: 'Retry' });
		// Coming back sends nothing by itself.
		expect(conversationMocks.sendMessage).toHaveBeenCalledTimes(1);
		fireEvent.click(retry);
		await waitFor(() => expect(conversationMocks.sendMessage).toHaveBeenCalledTimes(2));
	});

	it('does not offer to resend an opening that failed for a reason a retry cannot fix', async () => {
		conversationMocks.sendMessage.mockReset();
		conversationMocks.sendMessage.mockImplementation(async (_message, _history, callbacks) => {
			callbacks.onError?.('Please log in');
			return {
				success: false,
				error: 'Please log in',
				detectedError: {
					type: 'auth_expired',
					title: 'Authentication Required',
					message: 'Please log in',
					recoveryHint: 'Log in to the agent.',
					canRetry: false,
				},
			};
		});
		const screenAt = (visit: number) => (
			<LayerStackProvider>
				<WizardProvider>
					<ScreenAtConversation existingDocsContinue visit={visit} />
				</WizardProvider>
			</LayerStackProvider>
		);
		const { rerender } = render(screenAt(1));

		expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

		// Leaving the screen and coming back does not turn it into a retryable one.
		rerender(screenAt(2));
		expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
	});

	it('does not offer to resend the opening once a message of the user has failed after it', async () => {
		conversationMocks.sendMessage.mockReset();
		conversationMocks.sendMessage.mockImplementation(async (_message, _history, callbacks) => {
			callbacks.onError?.('Network timeout');
			return { success: false, error: 'Network timeout' };
		});
		render(
			<LayerStackProvider>
				<WizardProvider>
					<ScreenAtConversation existingDocsContinue />
				</WizardProvider>
			</LayerStackProvider>
		);
		await screen.findByRole('button', { name: 'Retry' });

		fireEvent.change(screen.getByPlaceholderText('Describe your project...'), {
			target: { value: 'Build a dashboard' },
		});
		fireEvent.click(screen.getByRole('button', { name: /Send/i }));

		fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
		expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
		expect(conversationMocks.sendMessage.mock.calls.map(([message]) => message)).toEqual([
			expect.stringContaining('existing Auto Run documents'),
			'Build a dashboard',
		]);
	});
});
