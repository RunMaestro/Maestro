import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { CueYamlEditor } from '../../../renderer/components/CueYamlEditor';
import { applyYamlSafeFix } from '../../../renderer/components/CueYamlEditor/YamlPolicyPanel';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { Theme } from '../../../renderer/types';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/components/ui/Modal', () => ({
	Modal: ({
		children,
		footer,
		title,
		testId,
		onClose,
		customHeader,
	}: {
		children: React.ReactNode;
		footer?: React.ReactNode;
		title: string;
		testId?: string;
		onClose: () => void;
		customHeader?: React.ReactNode;
	}) => (
		<div data-testid={testId} role="dialog" aria-label={title}>
			{customHeader && <div data-testid="custom-header">{customHeader}</div>}
			<button data-testid={`${testId}-close`} onClick={onClose}>
				Close
			</button>
			<div data-testid="modal-content">{children}</div>
			{footer && <div data-testid="modal-footer">{footer}</div>}
		</div>
	),
	ModalFooter: ({
		onCancel,
		onConfirm,
		confirmLabel,
		cancelLabel = 'Cancel',
		confirmDisabled,
	}: {
		onCancel: () => void;
		onConfirm: () => void;
		confirmLabel: string;
		cancelLabel?: string;
		confirmDisabled?: boolean;
		theme: Theme;
	}) => (
		<>
			<button onClick={onCancel}>{cancelLabel}</button>
			<button onClick={onConfirm} disabled={confirmDisabled}>
				{confirmLabel}
			</button>
		</>
	),
	MODAL_BUTTON_BASE_CLASS: 'px-3 py-1.5 rounded text-xs',
	MODAL_BUTTON_SECONDARY_CLASS: 'border',
}));

vi.mock('../../../renderer/constants/modalPriorities', () => ({
	MODAL_PRIORITIES: {
		CUE_YAML_EDITOR: 463,
		CUE_PATTERN_PREVIEW: 464,
		CONFIRM: 1000,
		CUE_POLICY_RISK_REVIEW: 1006,
		CUE_POLICY_CRITICAL_CONFIRM: 1007,
	},
}));

vi.mock('../../../renderer/stores/modalStore', () => {
	const state = {
		modals: new Map([['cueModal', { open: false, data: undefined }]]),
		openModal: vi.fn(),
		closeModal: vi.fn(),
	};
	const useModalStore = Object.assign(
		vi.fn((selector: (s: any) => any) => selector(state)),
		{ getState: () => state }
	);
	return {
		useModalStore,
		selectModalOpen: (id: string) => (s: any) => s.modals.get(id)?.open ?? false,
	};
});

const mockSession = {
	id: 'sess-1',
	toolType: 'claude-code',
	cwd: '/test/project',
};

vi.mock('../../../renderer/stores/sessionStore', () => ({
	useSessionStore: vi.fn((selector: (s: any) => any) => selector({ sessions: [mockSession] })),
	selectSessionById: (id: string) => (state: any) => state.sessions.find((s: any) => s.id === id),
}));

vi.mock('../../../renderer/utils/flashCopiedToClipboard', () => ({
	flashCopiedToClipboard: vi.fn(),
}));

vi.mock('../../../renderer/utils/sessionHelpers', () => ({
	buildSpawnConfigForAgent: vi.fn(),
}));

const mockReadYaml = vi.fn();
const mockWriteYaml = vi.fn();
const mockValidateYaml = vi.fn();
const mockRefreshSession = vi.fn();
const existingWindowMaestro = (window as any).maestro;

beforeEach(() => {
	vi.clearAllMocks();
	(window as any).maestro = {
		...existingWindowMaestro,
		cue: {
			...existingWindowMaestro?.cue,
			readYaml: mockReadYaml,
			writeYaml: mockWriteYaml,
			validateYaml: mockValidateYaml,
			refreshSession: mockRefreshSession,
		},
	};
	mockReadYaml.mockResolvedValue(null);
	mockWriteYaml.mockResolvedValue(undefined);
	mockValidateYaml.mockResolvedValue({ valid: true, errors: [] });
	mockRefreshSession.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	(window as any).maestro = existingWindowMaestro;
});

const defaultProps = {
	isOpen: true,
	onClose: vi.fn(),
	projectRoot: '/test/project',
	sessionId: 'sess-1',
	theme: mockTheme,
};

describe('CueYamlEditor policy diagnostics, consent TOCTOU, and safeFix security', () => {
	it('displays YamlPolicyPanel for Tier 0 floors, disables Save, and applies 1-click safeFix', async () => {
		const mockEvaluateConfig = vi
			.fn()
			.mockResolvedValueOnce({
				ok: false,
				outcome: 'block',
				chokePoint: 'config-save',
				preset: 'balanced',
				managedPolicyRevision: null,
				appliedWaivers: [],
				evaluatedAt: Date.now(),
				violations: [
					{
						policyId: 'cue.floor.shell-arg-safety',
						tier: 0,
						outcome: 'block',
						code: 'CUE_SAFETY_FLOOR_VIOLATION',
						message: 'Raw {{CUE_FILE_PATH}} inside shell command.',
						overridable: false,
						allowedScopes: [],
						maxDurationMs: null,
						requireConfirmPhrase: false,
						requireReason: false,
						enterpriseLocked: false,
						line: 3,
						safeFix: {
							label: 'Use "$CUE_FILE_PATH"',
							patch: { shell_arg_mode: 'env-only' },
						},
						blastRadius: {
							summary: 'Shell injection',
							affectedAgents: ['Agent'],
							affectedSubscriptions: ['lint'],
						},
						remediation: {
							summary: 'Use "$CUE_FILE_PATH" instead.',
						},
					},
				],
			})
			.mockResolvedValue({
				ok: true,
				outcome: 'allow',
				chokePoint: 'config-save',
				preset: 'balanced',
				managedPolicyRevision: null,
				appliedWaivers: [],
				evaluatedAt: Date.now(),
				violations: [],
			});

		(window as unknown as Record<string, Record<string, unknown>>).maestro.cuePolicy = {
			evaluateConfig: mockEvaluateConfig,
		};

		mockReadYaml.mockResolvedValue(
			'subscriptions:\n  - name: lint\n    command: "eslint {{CUE_FILE_PATH}}"'
		);

		render(<CueYamlEditor {...defaultProps} />);

		expect(await screen.findByTestId('yaml-policy-panel')).toBeInTheDocument();
		expect(screen.getByText(/1 Hard Floor \(blocks save\)/i)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Fix 1 hard floor to save' })).toBeDisabled();

		fireEvent.click(screen.getByTestId('yaml-policy-fix-cue.floor.shell-arg-safety'));
		await waitFor(() => {
			expect((screen.getByTestId('yaml-editor') as HTMLTextAreaElement).value).toContain(
				'"$CUE_FILE_PATH"'
			);
		});
		await waitFor(() => {
			expect(screen.queryByTestId('yaml-policy-panel')).not.toBeInTheDocument();
		});
	});

	it('evaluates the exact current draft on Save during the 500ms debounce and ignores stale async completions', async () => {
		let resolveFirstEval: ((res: unknown) => void) | null = null;
		const mockEvaluateConfig = vi.fn().mockImplementation((input: { yamlText?: string }) => {
			const text = input.yamlText ?? '';
			if (text.includes('stale-draft')) {
				return new Promise((resolve) => {
					resolveFirstEval = resolve;
				});
			}
			if (text.includes('permission_mode: full')) {
				return Promise.resolve({
					ok: false,
					outcome: 'escalate',
					chokePoint: 'config-save',
					preset: 'balanced',
					managedPolicyRevision: null,
					appliedWaivers: [],
					evaluatedAt: Date.now(),
					violations: [
						{
							policyId: 'cue.risk.shell-untrusted-payload',
							tier: 2,
							outcome: 'escalate',
							code: 'CUE_POLICY_BLOCKED',
							message: 'High-risk draft requires consent.',
							overridable: true,
							allowedScopes: ['once'],
							maxDurationMs: null,
							requireConfirmPhrase: false,
							requireReason: false,
							enterpriseLocked: false,
							blastRadius: {
								summary: 'High-risk change',
								affectedAgents: ['Agent'],
								affectedSubscriptions: ['risky'],
							},
							remediation: { summary: 'Review before saving.' },
						},
					],
				});
			}
			return Promise.resolve({
				ok: true,
				outcome: 'allow',
				chokePoint: 'config-save',
				preset: 'balanced',
				managedPolicyRevision: null,
				appliedWaivers: [],
				evaluatedAt: Date.now(),
				violations: [],
			});
		});

		(window as unknown as Record<string, Record<string, unknown>>).maestro.cuePolicy = {
			evaluateConfig: mockEvaluateConfig,
		};

		mockReadYaml.mockResolvedValue('subscriptions:\n  - name: clean\n    event: time.heartbeat');
		render(<CueYamlEditor {...defaultProps} />);
		await waitFor(() => {
			expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
		});

		fireEvent.change(screen.getByTestId('yaml-editor'), {
			target: { value: 'subscriptions:\n  - name: stale-draft\n    event: time.heartbeat' },
		});
		fireEvent.change(screen.getByTestId('yaml-editor'), {
			target: {
				value:
					'subscriptions:\n  - name: risky\n    event: github.issue\n    permission_mode: full',
			},
		});

		fireEvent.click(screen.getByText('Save'));

		expect(await screen.findByTestId('cue-policy-risk-modal')).toBeInTheDocument();
		expect(mockWriteYaml).not.toHaveBeenCalled();

		if (resolveFirstEval) {
			act(() => {
				resolveFirstEval!({
					ok: true,
					outcome: 'allow',
					chokePoint: 'config-save',
					preset: 'balanced',
					managedPolicyRevision: null,
					appliedWaivers: [],
					evaluatedAt: Date.now(),
					violations: [],
				});
			});
		}
		expect(screen.getByTestId('yaml-policy-panel')).toBeInTheDocument();
	});

	it('passes the owning sessionId to evaluateConfig so session-bound waivers clear inline and on reopen', async () => {
		const mockEvaluateConfig = vi.fn().mockResolvedValue({
			ok: true,
			outcome: 'allow',
			chokePoint: 'config-save',
			preset: 'balanced',
			managedPolicyRevision: null,
			appliedWaivers: [],
			evaluatedAt: Date.now(),
			violations: [],
		});

		(window as unknown as Record<string, Record<string, unknown>>).maestro.cuePolicy = {
			evaluateConfig: mockEvaluateConfig,
		};

		mockReadYaml.mockResolvedValue('subscriptions:\n  - name: clean\n    event: time.heartbeat');
		render(<CueYamlEditor {...defaultProps} />);

		await waitFor(() => {
			expect(mockEvaluateConfig).toHaveBeenCalledWith(
				expect.objectContaining({
					projectRoot: defaultProps.projectRoot,
					sessionId: defaultProps.sessionId,
					chokePoint: 'config-save',
				})
			);
		});
	});

	it('applyYamlSafeFix updates list-header permission_mode and restricts fallback scans to the flagged subscription block', () => {
		const headerYaml = [
			'subscriptions:',
			'  - name: safe-sub',
			'    event: time.heartbeat',
			'    permission_mode: readonly',
			'  - permission_mode: full',
			'    name: risky-sub',
			'    event: github.issue',
		].join('\n');

		const baseViolation: CuePolicyViolation = {
			policyId: 'cue.critical.unattended-full-access',
			tier: 3,
			outcome: 'escalate',
			code: 'CUE_POLICY_BLOCKED',
			message: 'Full access on external trigger.',
			overridable: true,
			allowedScopes: ['once'],
			maxDurationMs: null,
			requireConfirmPhrase: true,
			requireReason: true,
			enterpriseLocked: false,
			line: 5,
			safeFix: {
				label: 'Use standard permission mode',
				patch: { permission_mode: 'standard' },
			},
			blastRadius: {
				summary: 'Full access on risky-sub',
				affectedAgents: ['Agent'],
				affectedSubscriptions: ['risky-sub'],
			},
			remediation: { summary: 'Switch to standard.' },
		};

		const fixedHeader = applyYamlSafeFix(headerYaml, baseViolation);
		expect(fixedHeader).toContain('    permission_mode: readonly');
		expect(fixedHeader).toContain('  - permission_mode: standard');

		const fixedWithoutLine = applyYamlSafeFix(headerYaml, {
			...baseViolation,
			line: undefined,
		});
		expect(fixedWithoutLine).toContain('    permission_mode: readonly');
		expect(fixedWithoutLine).toContain('  - permission_mode: standard');

		const noPermOnFlagged = [
			'subscriptions:',
			'  - name: safe-sub',
			'    permission_mode: readonly',
			'  - name: risky-sub',
			'    event: github.issue',
		].join('\n');
		expect(applyYamlSafeFix(noPermOnFlagged, { ...baseViolation, line: undefined })).toBe(
			noPermOnFlagged
		);
	});
});
