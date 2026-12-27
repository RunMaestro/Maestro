import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ProviderUsageStrip } from '../../../../renderer/components/UsageDashboard/quota/ProviderUsageStrip';
import type { QuotaSource } from '../../../../renderer/components/UsageDashboard/quota/quotaSources';
import { mockTheme as theme } from '../../../helpers/mockTheme';

function source(identity: Pick<QuotaSource, 'toolType' | 'sectionId' | 'label'>): QuotaSource {
	return {
		...identity,
		hasDetails: () => true,
		isLoaded: () => true,
		isBusy: () => false,
		load: vi.fn(async () => {}),
		sample: vi.fn(async () => {}),
		subscribe: () => () => {},
	};
}

function renderStrip() {
	const claude = source({
		toolType: 'claude-code',
		sectionId: 'anthropic-usage',
		label: 'Anthropic',
	});
	const codex = source({ toolType: 'codex', sectionId: 'codex-usage', label: 'OpenAI' });
	const onSelectSource = vi.fn();
	render(
		<ProviderUsageStrip
			sources={[claude, codex]}
			totals={{
				'claude-code': {
					accounts: 8,
					agents: 92,
					needsLogin: 1,
					peakPercent: 72.6,
					sampledAtMs: 1,
				},
			}}
			theme={theme}
			onSelectSource={onSelectSource}
		/>
	);
	return { claude, codex, onSelectSource };
}

describe('ProviderUsageStrip', () => {
	it('shows what a source reported, and no numbers for one that has not reported', () => {
		renderStrip();
		const reported = screen.getByTestId('provider-usage-cell-claude-code');
		expect(reported).toHaveTextContent('8 accounts · 92 agents');
		expect(reported).toHaveTextContent('73% peak');
		expect(reported).toHaveTextContent('1 needs login');
		expect(screen.getByTestId('provider-usage-cell-codex').textContent).toBe('OpenAI');
	});

	it('goes to the clicked source', () => {
		const { codex, onSelectSource } = renderStrip();
		fireEvent.click(screen.getByTestId('provider-usage-cell-codex'));
		expect(onSelectSource).toHaveBeenCalledWith(codex);
	});

	it('samples every source from Refresh all', () => {
		const { claude, codex } = renderStrip();
		fireEvent.click(screen.getByTestId('provider-usage-refresh-all'));
		expect(claude.sample).toHaveBeenCalledTimes(1);
		expect(codex.sample).toHaveBeenCalledTimes(1);
	});
});
