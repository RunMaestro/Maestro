/**
 * Tests for the Auto Run dialog's goal inputs.
 *
 * @file src/renderer/hooks/batch/useGoalDrivenConfig.ts
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useGoalDrivenConfig } from '../../../../renderer/hooks/batch/useGoalDrivenConfig';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../helpers/mockSession';

describe('useGoalDrivenConfig', () => {
	afterEach(() => useSessionStore.setState({ sessions: [], activeSessionId: '' }));

	it('saves an edit to its own agent when the dialog goes away before the delay', () => {
		const one = createMockSession({ id: 'one' });
		const two = createMockSession({ id: 'two' });
		useSessionStore.setState({ sessions: [one, two], activeSessionId: 'one' });
		const { result, unmount } = renderHook(() =>
			useGoalDrivenConfig({ sessionId: 'one', activeSession: one })
		);
		act(() => result.current.setVerifyCommand('npm test'));
		unmount();

		const saved = useSessionStore
			.getState()
			.sessions.map((s) => s.autoRunGoalConfig?.verifyCommand);
		expect(saved).toEqual(['npm test', undefined]);
	});
});
