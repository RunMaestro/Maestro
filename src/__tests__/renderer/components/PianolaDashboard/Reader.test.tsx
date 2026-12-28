import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Reader } from '../../../../renderer/components/PianolaDashboard/Reader';
import type { PianolaSupervisorState } from '../../../../renderer/components/PianolaDashboard/usePianolaSupervisor';
import type {
	PianolaReaderSetting,
	PianolaReaderTestResult,
} from '../../../../shared/pianola/reader-setting';

function makeSupervisor(
	setting: PianolaReaderSetting,
	setReader = vi.fn().mockResolvedValue(undefined),
	testReader?: () => Promise<PianolaReaderTestResult>
): PianolaSupervisorState {
	return {
		reader: {
			name: 'Claude Code (opus)',
			problem: null,
			setting,
		},
		setReader,
		...(testReader ? { testReader } : {}),
		canConfigure: true,
	} as unknown as PianolaSupervisorState;
}

describe('Reader', () => {
	it('keeps unsaved custom CLI edits intact across 4-second supervisor polls with fresh setting objects', () => {
		const setReader = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(
			<Reader supervisor={makeSupervisor({ mode: 'strong' }, setReader)} decisions={[]} />
		);

		const modeSelect = screen.getByLabelText('Model that reads finished turns');
		fireEvent.change(modeSelect, { target: { value: 'custom' } });

		const providerSelect = screen.getByLabelText('CLI provider for turn reader');
		fireEvent.change(providerSelect, { target: { value: 'codex' } });

		const modelInput = screen.getByLabelText('Model id for CLI provider');
		fireEvent.change(modelInput, { target: { value: 'gpt-5.4' } });

		// Simulate a 4-second supervisor poll returning a new object with unchanged saved values
		rerender(<Reader supervisor={makeSupervisor({ mode: 'strong' }, setReader)} decisions={[]} />);

		expect(
			(screen.getByLabelText('Model that reads finished turns') as HTMLSelectElement).value
		).toBe('custom');
		expect((screen.getByLabelText('CLI provider for turn reader') as HTMLSelectElement).value).toBe(
			'codex'
		);
		expect((screen.getByLabelText('Model id for CLI provider') as HTMLInputElement).value).toBe(
			'gpt-5.4'
		);

		fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
		expect(setReader).toHaveBeenCalledWith({
			mode: 'custom',
			provider: 'codex',
			model: 'gpt-5.4',
		});
	});

	it('keeps unsaved local endpoint edits intact across supervisor polls and submits trimmed values', () => {
		const setReader = vi.fn().mockResolvedValue(undefined);
		const { rerender } = render(
			<Reader
				supervisor={makeSupervisor({ mode: 'local', model: 'qwen3:8b' }, setReader)}
				decisions={[]}
			/>
		);

		const modelInput = screen.getByLabelText('Local model name');
		const endpointInput = screen.getByLabelText('Local endpoint URL');
		fireEvent.change(modelInput, { target: { value: ' llama-3.3 ' } });
		fireEvent.change(endpointInput, { target: { value: ' http://127.0.0.1:1234/v1 ' } });

		// Fresh polled setting object with the same saved primitive values must not reset inputs
		rerender(
			<Reader
				supervisor={makeSupervisor({ mode: 'local', model: 'qwen3:8b' }, setReader)}
				decisions={[]}
			/>
		);

		expect((screen.getByLabelText('Local model name') as HTMLInputElement).value).toBe(
			' llama-3.3 '
		);
		expect((screen.getByLabelText('Local endpoint URL') as HTMLInputElement).value).toBe(
			' http://127.0.0.1:1234/v1 '
		);

		fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
		expect(setReader).toHaveBeenCalledWith({
			mode: 'local',
			model: 'llama-3.3',
			endpoint: 'http://127.0.0.1:1234/v1',
		});
	});

	it('runs the Test reader health probe, shows latency or errors, and clears status when reader changes', async () => {
		const testReader = vi
			.fn<() => Promise<PianolaReaderTestResult>>()
			.mockResolvedValueOnce({
				ok: true,
				readerName: 'Codex (gpt-5.4)',
				latencyMs: 1200,
			})
			.mockResolvedValueOnce({
				ok: false,
				readerName: 'Codex (gpt-5.4)',
				latencyMs: 300,
				error: 'Connection refused',
			});

		const { rerender } = render(
			<Reader
				supervisor={makeSupervisor(
					{ mode: 'custom', provider: 'codex', model: 'gpt-5.4' },
					vi.fn(),
					testReader
				)}
				decisions={[]}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Test reader' }));
		await waitFor(() =>
			expect(screen.getByRole('status')).toHaveTextContent('Codex (gpt-5.4) responded in 1.2s.')
		);

		fireEvent.click(screen.getByRole('button', { name: 'Test reader' }));
		await waitFor(() =>
			expect(screen.getByRole('status')).toHaveTextContent('Test failed: Connection refused')
		);

		// Switching the saved reader clears stale probe status
		rerender(
			<Reader supervisor={makeSupervisor({ mode: 'strong' }, vi.fn(), testReader)} decisions={[]} />
		);
		expect(screen.queryByRole('status')).toBeNull();
	});

	it('ignores late test results when saved reader settings change mid-probe', async () => {
		let resolveProbe!: (result: PianolaReaderTestResult) => void;
		const testReader = vi.fn<() => Promise<PianolaReaderTestResult>>(
			() =>
				new Promise((resolve) => {
					resolveProbe = resolve;
				})
		);

		const { rerender } = render(
			<Reader
				supervisor={makeSupervisor(
					{ mode: 'custom', provider: 'codex', model: 'gpt-5.4' },
					vi.fn(),
					testReader
				)}
				decisions={[]}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Test reader' }));
		expect(screen.getByRole('button', { name: 'Testing...' })).toBeDisabled();

		// User switches saved reader before the first probe resolves
		rerender(
			<Reader
				supervisor={makeSupervisor({ mode: 'local', model: 'qwen3:8b' }, vi.fn(), testReader)}
				decisions={[]}
			/>
		);
		expect(screen.getByRole('button', { name: 'Test reader' })).toBeEnabled();

		// Late result from reader A must not appear beneath reader B
		resolveProbe({ ok: true, readerName: 'Codex (gpt-5.4)', latencyMs: 1500 });
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.queryByRole('status')).toBeNull();
	});
});
