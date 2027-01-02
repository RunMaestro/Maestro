/** Where the trigger panel offers the battery choice, and what it stores. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { TriggerConfig } from '../../../../../renderer/components/CuePipelineEditor/panels/triggers/TriggerConfig';
import { THEMES } from '../../../../../renderer/constants/themes';
import {
	__resetPendingEditsRegistryForTests,
	flushAllPendingEdits,
} from '../../../../../renderer/hooks/cue/pendingEditsRegistry';
import type {
	CueEventType,
	PipelineNode,
	TriggerNodeData,
} from '../../../../../shared/cue-pipeline-types';

function renderTrigger(eventType: CueEventType, config: TriggerNodeData['config'] = {}) {
	const node: PipelineNode = {
		id: 'trigger-1',
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: { eventType, label: 'Demo', config } as TriggerNodeData,
	};
	const onUpdateNode = vi.fn();
	const { unmount } = render(
		<TriggerConfig node={node} theme={THEMES['dracula']} onUpdateNode={onUpdateNode} />
	);
	return { onUpdateNode, unmount };
}

afterEach(() => __resetPendingEditsRegistryForTests());

describe('TriggerConfig - On battery', () => {
	it('is offered on an event that can wait', () => {
		for (const event of ['time.heartbeat', 'presence.return', 'presence.leave'] as const) {
			const { unmount } = renderTrigger(event);
			expect(screen.getByLabelText('On battery')).toBeTruthy();
			unmount();
		}
	});

	it('is not offered on an event that never waits', () => {
		for (const event of ['time.once', 'power.battery'] as const) {
			const { unmount } = renderTrigger(event);
			expect(screen.queryByLabelText('On battery')).toBeNull();
			unmount();
		}
	});

	it('stores a choice, and removes the key to follow the setting', () => {
		const { onUpdateNode } = renderTrigger('time.heartbeat', {
			interval_minutes: 30,
			on_battery: 'hold',
		});
		const pick = (to: string) => {
			fireEvent.click(screen.getByLabelText('On battery'));
			fireEvent.click(screen.getByRole('option', { name: to }));
			flushAllPendingEdits();
			return onUpdateNode.mock.calls.at(-1)?.[1].config;
		};
		expect(pick('Run on battery')).toMatchObject({ on_battery: 'run' });
		expect(pick('Follow the Save battery setting')).not.toHaveProperty('on_battery');
	});
});
