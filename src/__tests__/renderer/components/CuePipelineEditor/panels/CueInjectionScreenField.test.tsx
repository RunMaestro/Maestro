/**
 * Tests for CueInjectionScreenField, the prompt-injection screen on a Cue
 * trigger.
 *
 * What these guard: the screen is two halves, the setting here and a classifier
 * on this computer. The field has to say whether one can answer and what
 * happens to events until it can, because that differs by mode and by trigger.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

import { CueInjectionScreenField } from '../../../../../renderer/components/CuePipelineEditor/panels/CueInjectionScreenField';
import { THEMES } from '../../../../../renderer/constants/themes';
import type { CueInjectionScreenSetting } from '../../../../../shared/cue/injection-screen';
import type { CueInjectionScreenStatus } from '../../../../../shared/cue/screen-status';

const theme = THEMES['dracula'];
const getScreenStatus = vi.mocked(window.maestro.cue.getScreenStatus);

function screenIs(injection: CueInjectionScreenStatus) {
	getScreenStatus.mockResolvedValue({
		injection,
		susFactor: { enabledAgents: 0, required: false, failMode: 'open' },
	});
}
const OFF: CueInjectionScreenStatus = { state: 'off', detail: 'No classifier is installed.' };
const UNAVAILABLE: CueInjectionScreenStatus = {
	state: 'unavailable',
	detail: 'Prompt Guard 2 is not installed.',
	suggestedAction: 'Download it.',
};

function renderField(value: Partial<CueInjectionScreenSetting> = {}, eventType = 'github.issue') {
	const onChange = vi.fn();
	render(
		<CueInjectionScreenField
			theme={theme}
			eventType={eventType}
			value={{ mode: 'auto', ...value }}
			onChange={onChange}
		/>
	);
	return onChange;
}

describe('CueInjectionScreenField', () => {
	beforeEach(() => {
		getScreenStatus.mockReset();
		screenIs({ state: 'ready', detail: 'Runs on every installed classifier.' });
	});

	it('says what automatic does for this trigger', () => {
		const { unmount } = render(
			<CueInjectionScreenField
				theme={theme}
				eventType="github.issue"
				value={{ mode: 'auto' }}
				onChange={vi.fn()}
			/>
		);
		expect(screen.getByText('Automatic: screen every event')).toBeInTheDocument();
		unmount();
		renderField({}, 'task.pending');
		expect(screen.getByText('Automatic: screen commands that use this text')).toBeInTheDocument();
	});

	it('changes the mode, keeping the threshold', () => {
		const onChange = renderField({ threshold: 0.6 });
		fireEvent.click(screen.getByRole('button', { name: 'Prompt-injection screen' }));
		fireEvent.click(screen.getByText('Always screen'));
		expect(onChange).toHaveBeenCalledWith({ mode: 'on', threshold: 0.6 });
	});

	it('shows the default threshold and reports a new one, keeping the mode', () => {
		const onChange = renderField({ mode: 'on' });
		const input = screen.getByTestId('cue-injection-threshold');
		expect(input).toHaveValue(0.8);

		fireEvent.change(input, { target: { value: '0.65' } });
		expect(onChange).toHaveBeenCalledWith({ mode: 'on', threshold: 0.65 });
	});

	it('does not report a threshold that cannot be saved', () => {
		const onChange = renderField({ mode: 'on' });
		const input = screen.getByTestId('cue-injection-threshold');
		for (const value of ['', '0', '1.5', '-1']) {
			fireEvent.change(input, { target: { value } });
		}
		expect(onChange).not.toHaveBeenCalled();
	});

	it('hides the threshold and the readiness line when the screen is off', async () => {
		screenIs(OFF);
		renderField({ mode: 'off' });
		await Promise.resolve();
		expect(screen.queryByTestId('cue-injection-threshold')).not.toBeInTheDocument();
		expect(screen.queryByTestId('cue-injection-screen-not-ready')).not.toBeInTheDocument();
	});

	it('says nothing is screened when the default applies and no classifier is installed', async () => {
		screenIs(OFF);
		renderField({ mode: 'auto' });

		const note = await screen.findByTestId('cue-injection-screen-not-ready');
		expect(note).toHaveTextContent('No classifier is installed.');
		expect(note).toHaveTextContent('Until then, nothing is screened.');
	});

	it('says events are held when the screen in force cannot run', async () => {
		screenIs(UNAVAILABLE);
		renderField({ mode: 'auto' });

		const note = await screen.findByTestId('cue-injection-screen-not-ready');
		expect(note).toHaveTextContent('Prompt Guard 2 is not installed. Download it.');
		expect(note).toHaveTextContent('events are held for you');
	});

	it('names both halves of the policy for a trigger on local text', async () => {
		screenIs(OFF);
		renderField({ mode: 'on' }, 'task.pending');

		expect(await screen.findByTestId('cue-injection-screen-not-ready')).toHaveTextContent(
			'Until then, a command is held for you and a prompt starts unscreened with a warning.'
		);
	});

	it('names what screens once it is ready', async () => {
		renderField({ mode: 'on' });

		expect(await screen.findByTestId('cue-injection-screen-ready')).toHaveTextContent(
			'Runs on every installed classifier.'
		);
		expect(screen.queryByTestId('cue-injection-screen-not-ready')).not.toBeInTheDocument();
	});
});
