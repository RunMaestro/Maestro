import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AGENT_COMMAND_CHECK_DELAY_MS,
	useAgentCommandCheck,
	type AgentCommandLocation,
} from '../../../renderer/hooks/agent/useAgentCommandCheck';

const checkCommand = vi.mocked(window.maestro.agents.checkCommand);

const flush = () => act(async () => {});
const settle = () =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(AGENT_COMMAND_CHECK_DELAY_MS);
	});

function mount(command: string, location: AgentCommandLocation = {}) {
	return renderHook(
		(props: { command: string; location: AgentCommandLocation }) =>
			useAgentCommandCheck(props.command, props.location),
		{ initialProps: { command, location } }
	);
}

describe('useAgentCommandCheck', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		checkCommand.mockReset();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('never shows the last answer for a command that is still being typed', async () => {
		checkCommand.mockResolvedValue(false);
		const { result, rerender } = mount('gemin');
		await flush();
		expect(result.current.found).toBe(false);

		checkCommand.mockResolvedValue(true);
		rerender({ command: 'gemini', location: {} });
		expect(result.current.found).toBeNull();
		await settle();
		expect(result.current.found).toBe(true);
		expect(checkCommand.mock.calls).toEqual([
			['gemin', undefined],
			['gemini', undefined],
		]);
	});

	it('drops an answer that lands after the agent moved to another machine', async () => {
		let answerLocal!: (found: boolean) => void;
		checkCommand.mockReturnValueOnce(new Promise((resolve) => (answerLocal = resolve)));
		checkCommand.mockResolvedValueOnce(true);
		const { result, rerender } = mount('goose');
		rerender({ command: 'goose', location: { isSshEnabled: true, sshRemoteId: 'r1' } });
		await flush();
		expect(checkCommand).toHaveBeenLastCalledWith('goose', 'r1');

		await act(async () => answerLocal(false));
		expect(result.current.found).toBe(true);
	});

	it('checks nothing while a remote agent has no remote, rather than looking on this machine', async () => {
		const { result } = mount('goose', { isSshEnabled: true });
		await settle();
		expect(checkCommand).not.toHaveBeenCalled();
		expect(result.current).toMatchObject({ found: null, isChecking: false });
	});

	it('keeps the answer on screen while it looks again', async () => {
		checkCommand.mockResolvedValueOnce(false);
		const { result } = mount('goose');
		await flush();

		let answer!: (found: boolean) => void;
		checkCommand.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		act(() => result.current.recheck());
		expect(result.current).toMatchObject({ found: false, isChecking: true });
		await act(async () => answer(true));
		expect(result.current).toMatchObject({ found: true, isChecking: false });
	});

	it('reports a failed check as not known, not as missing', async () => {
		checkCommand.mockRejectedValue(new Error('bridge closed'));
		const { result } = mount('goose');
		await flush();
		expect(result.current).toMatchObject({ found: null, isChecking: false });
	});
});
