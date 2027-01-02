import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StartContextSection } from '../../../../renderer/components/UsageDashboard/ModelUsage/StartContextSection';
import {
	createStartContextFold,
	summarizeStartContext,
	type StartContextReport,
} from '../../../../shared/startContext';
import { mockTheme } from '../../../helpers/mockTheme';
import { freshSession } from '../../../helpers/startContextTranscript';

const getStartContext = vi.fn<(agentId: string) => Promise<StartContextReport>>();

function measured(): StartContextReport {
	const sessions = Array.from({ length: 5 }, () => {
		const fold = createStartContextFold();
		freshSession().forEach(fold.line);
		const result = fold.finish();
		if (result.state !== 'fresh') throw new Error(result.state);
		return result.session;
	});
	return summarizeStartContext(sessions, { days: 7, omittedFiles: 0, unreadableFiles: 0 });
}

beforeEach(() => {
	getStartContext.mockReset();
	(window as unknown as { maestro: unknown }).maestro = { context: { getStartContext } };
	render(<StartContextSection theme={mockTheme} agent={{ id: 'alpha', name: 'Alpha' }} />);
});

const measure = () => fireEvent.click(screen.getByTestId('start-context-read'));

describe('StartContextSection', () => {
	it('reads only when asked, then shows the sources and what went unused', async () => {
		getStartContext.mockResolvedValue(measured());
		expect(getStartContext).not.toHaveBeenCalled();
		measure();
		expect(await screen.findByTestId('start-context-report')).toHaveTextContent('/work/CLAUDE.md');
		expect(getStartContext).toHaveBeenCalledExactlyOnceWith('alpha');
		expect(
			screen.getByRole('listitem', { name: /^Instruction files: 1,000 tokens/ })
		).toBeVisible();
		expect(screen.getByTestId('start-context-unused')).toHaveTextContent('2 of 2 skills');
	});

	it('says why an agent cannot be measured', async () => {
		getStartContext.mockResolvedValue({ state: 'unavailable', reason: 'Runs elsewhere.' });
		measure();
		expect(await screen.findByText('Runs elsewhere.')).toBeInTheDocument();
	});

	it('keeps the last report when the next read fails', async () => {
		getStartContext.mockResolvedValueOnce(measured());
		measure();
		await screen.findByTestId('start-context-report');
		getStartContext.mockRejectedValueOnce(new Error('No agent'));
		measure();
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'No agent The previous report is still shown.'
		);
		expect(screen.getByTestId('start-context-report')).toBeInTheDocument();
	});
});
