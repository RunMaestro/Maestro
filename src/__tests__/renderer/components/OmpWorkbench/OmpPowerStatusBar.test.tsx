import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { OmpPowerStatusBar } from '../../../../renderer/components/OmpWorkbench/OmpPowerStatusBar';
import {
	useOmpWorkbenchStore,
	type OmpSessionRuntimeState,
} from '../../../../renderer/stores/ompWorkbenchStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { ToolType } from '../../../../shared/types';
import { createMockAITab } from '../../../helpers/mockTab';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const USAGE = {
	inputTokens: 1000,
	outputTokens: 200,
	cacheReadInputTokens: 2_000_000,
	cacheCreationInputTokens: 0,
	totalCostUsd: 7.99,
	contextWindow: 100_000,
};

function renderBar(toolType: ToolType, runtime?: Partial<OmpSessionRuntimeState>) {
	const tab = createMockAITab({ id: 'tab-1', usageStats: USAGE, customModel: 'some-model' });
	const session = createMockSession({
		id: 'agent-1',
		toolType,
		cwd: '/work/project',
		aiTabs: [tab],
		activeTabId: tab.id,
	});
	useOmpWorkbenchStore.setState({
		sessions: runtime
			? {
					'agent-1-ai-tab-1': {
						sessionId: 'agent-1-ai-tab-1',
						tabId: tab.id,
						warm: false,
						mode: null,
						badges: [],
						jobs: [],
						subagents: [],
						commands: [],
						liveState: null,
						...runtime,
					},
				}
			: {},
	});
	return render(<OmpPowerStatusBar theme={mockTheme} session={session} activeTab={tab} />);
}

describe('OmpPowerStatusBar', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({
			studioUxEnabled: false,
			encoreFeatures: { ...s.encoreFeatures, ompWorkbench: true },
			ompWorkbenchSettings: {
				...s.ompWorkbenchSettings,
				powerStatusBar: true,
				composerVimMode: false,
			},
		}));
	});

	it('stays away from an agent that runs on its stock CLI', () => {
		const { container } = renderBar('claude-code', { warm: true, mode: 'plan' });
		expect(container).toBeEmptyDOMElement();
	});

	it('stays away from a native harness whose runtime has nothing to report', () => {
		expect(renderBar('antigravity').container).toBeEmptyDOMElement();
	});

	it('shows runtime status without repeating the header or the composer', () => {
		renderBar('omp', { warm: true, mode: 'plan' });
		const bar = screen.getByTestId('omp-power-status-bar');
		expect(bar).toHaveTextContent('Warm');
		expect(bar).toHaveTextContent('plan');
		expect(bar).toHaveTextContent('tree');
		for (const repeated of ['some-model', '/work/project', '$7.99', 'cache:', 'ctx:', 'jobs:']) {
			expect(bar).not.toHaveTextContent(repeated);
		}
	});

	it('keeps the Vim mode indicator for every agent', () => {
		useSettingsStore.setState((s) => ({
			ompWorkbenchSettings: { ...s.ompWorkbenchSettings, composerVimMode: true },
		}));
		renderBar('claude-code');
		expect(screen.getByTestId('omp-power-status-bar')).toHaveTextContent(/NORMAL|INSERT/);
	});
});
