/**
 * The offer under a reply that declined a step, and the preview behind it: the
 * card sends nothing, and the dialog sends what it shows.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const service = vi.hoisted(() => ({
	prepareDeclinedStep: vi.fn(),
	askDeclinedStep: vi.fn(),
	dismissDeclinedStep: vi.fn(),
}));
vi.mock('../../../renderer/services/declinedStep', () => service);

import { DeclinedStepCard } from '../../../renderer/components/DeclinedStepCard';
import { DeclinedStepModal } from '../../../renderer/components/DeclinedStepModal';
import { TerminalOutput } from '../../../renderer/components/TerminalOutput/TerminalOutput';
import type { TerminalOutputProps } from '../../../renderer/components/TerminalOutput/types';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useModalStore } from '../../../renderer/stores/modalStore';
import type { LogEntry } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { mockTheme } from '../../helpers/mockTheme';

const step = (extra = {}): LogEntry => ({
	id: 'step-1',
	timestamp: 1,
	source: 'system',
	text: '',
	declinedStep: {
		step: 'Enter the card number.',
		quote: "I won't enter the card number",
		fromModel: 'Opus 5.5',
		status: 'offered',
		...extra,
	} as LogEntry['declinedStep'],
});
const REQUEST = {
	ok: true,
	preview: {
		stepId: 'step-1',
		toModel: 'flash:cloud',
		runsHere: false,
		message: 'Please do this step',
		context: 'User: Buy it',
		included: 1,
		omitted: 9,
		redacted: true,
		tokens: 1200,
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	service.prepareDeclinedStep.mockReturnValue(REQUEST);
	service.askDeclinedStep.mockReturnValue(null);
});

describe('DeclinedStepCard', () => {
	const card = (log: LogEntry) =>
		render(<DeclinedStepCard log={log} theme={mockTheme} sessionId="a1" tabId="t1" />);

	it('opens the preview on Ask, and sends nothing', () => {
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		card(step());
		expect(screen.getByTestId('declined-step-card')).toHaveTextContent(
			'Opus 5.5 declined a stepEnter the card number.'
		);
		fireEvent.click(screen.getByRole('button', { name: /^Ask / }));
		expect(openModal).toHaveBeenCalledWith('declinedStep', {
			sessionId: 'a1',
			tabId: 't1',
			stepId: 'step-1',
		});
		expect(service.askDeclinedStep).not.toHaveBeenCalled();
	});

	it('dismisses, reports a sent step without buttons, and hides a dismissed one', () => {
		const { unmount } = card(step());
		fireEvent.click(screen.getByRole('button', { name: 'Dismiss the declined step' }));
		expect(service.dismissDeclinedStep).toHaveBeenCalledWith('a1', 't1', 'step-1');
		unmount();

		const sent = card(step({ status: 'sent', toModel: 'flash:cloud' }));
		expect(screen.getByTestId('declined-step-card')).toHaveTextContent('Asked flash:cloud');
		expect(screen.queryByRole('button')).toBeNull();
		sent.unmount();

		card(step({ status: 'dismissed' }));
		expect(screen.queryByTestId('declined-step-card')).toBeNull();
	});
});

describe('the declined step row in a transcript', () => {
	const props: Omit<TerminalOutputProps, 'session'> = {
		theme: mockTheme,
		fontFamily: 'monospace',
		activeFocus: 'main',
		outputSearchOpen: false,
		outputSearchQuery: '',
		outputSearchRegex: false,
		setOutputSearchOpen: vi.fn(),
		setOutputSearchQuery: vi.fn(),
		setOutputSearchRegex: vi.fn(),
		setActiveFocus: vi.fn(),
		setLightboxImage: vi.fn(),
		inputRef: { current: null },
		logsEndRef: { current: null },
		maxOutputLines: 1000,
		markdownEditMode: false,
		setMarkdownEditMode: vi.fn(),
	};
	const transcript = (log: LogEntry) => {
		const tab = createMockAITab({ id: 't1', logs: [log] });
		const session = createMockSession({ id: 'a1', aiTabs: [tab], activeTabId: tab.id });
		return (
			<LayerStackProvider>
				<TerminalOutput {...props} session={session} />
			</LayerStackProvider>
		);
	};

	// The status changes with the same id and text, so the row's memo must see it.
	it('redraws in place when the step is sent, and goes away when it is dismissed', () => {
		const { rerender } = render(transcript(step()));
		expect(screen.getByTestId('declined-step-card')).toHaveTextContent('declined a step');

		rerender(transcript(step({ status: 'sent', toModel: 'flash:cloud' })));
		expect(screen.getByTestId('declined-step-card')).toHaveTextContent('Asked flash:cloud');

		rerender(transcript(step({ status: 'dismissed' })));
		expect(screen.queryByTestId('declined-step-card')).toBeNull();
	});
});

describe('DeclinedStepModal', () => {
	const onClose = vi.fn();
	const modal = () =>
		render(
			<LayerStackProvider>
				<DeclinedStepModal
					theme={mockTheme}
					onClose={onClose}
					sessionId="a1"
					tabId="t1"
					stepId="step-1"
				/>
			</LayerStackProvider>
		);

	it('shows the text, says it leaves the machine, and sends that same request', () => {
		modal();
		const dialog = screen.getByTestId('declined-step-modal');
		expect(dialog).toHaveTextContent('Please do this step');
		expect(dialog).toHaveTextContent('User: Buy it');
		expect(dialog).toHaveTextContent('The text below leaves it.');
		expect(dialog).toHaveTextContent('Secrets were removed');
		fireEvent.click(screen.getByRole('button', { name: 'Send' }));
		expect(service.askDeclinedStep).toHaveBeenCalledWith('a1', 't1', REQUEST);
		expect(onClose).toHaveBeenCalled();
	});

	it('stays open with the reason when it cannot send', () => {
		service.askDeclinedStep.mockReturnValue('This step was already sent.');
		modal();
		fireEvent.click(screen.getByRole('button', { name: 'Send' }));
		expect(screen.getByText('This step was already sent.')).toBeInTheDocument();
		expect(onClose).not.toHaveBeenCalled();
	});
});
