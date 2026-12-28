import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
	CueSafetyTab,
	type CueSafetyTabProps,
} from '../../../../renderer/components/CueModal/CueSafetyTab';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { getCueBoundaryPresetConfig } from '../../../../shared/cue/policy-registry';
import type { CuePolicyAuditEvent, CueWaiverRecord } from '../../../../shared/cue/policy-contracts';
import type { CueScreenStatus } from '../../../../shared/cue/screen-status';
import { mockTheme } from '../../../helpers/mockTheme';

const NOW = 1_760_000_000_000;

function makeWaiver(overrides: Partial<CueWaiverRecord> = {}): CueWaiverRecord {
	return {
		waiverId: 'waiv-1',
		receiptId: 'rcpt-1001',
		policyId: 'cue.risk.shell-untrusted-payload',
		tier: 2,
		scope: 'duration',
		subscriptionName: 'pr-lint',
		subscriptionHash: 'a3f9c2d1e4b567890abcdef123456789',
		managedPolicyRevision: null,
		actorSurface: 'desktop-ui',
		reason: 'Runs read-only eslint on changed paths',
		confirmPhraseVerified: false,
		anchorKind: 'local-file',
		createdAt: NOW - 60_000,
		expiresAt: NOW + 42 * 60_000,
		remainingUses: null,
		revokedAt: null,
		...overrides,
	};
}

function makeAuditEvent(
	index: number,
	overrides: Partial<CuePolicyAuditEvent> = {}
): CuePolicyAuditEvent {
	return {
		seq: index + 1,
		eventId: `evt-${index + 1}`,
		receiptId: `rcpt_${String(index + 1).padStart(4, '0')}`,
		prevHash: '0'.repeat(64),
		timestamp: NOW - index * 60_000,
		kind: index % 2 === 0 ? 'waiver_granted' : 'policy_blocked',
		policyId: index % 2 === 0 ? 'cue.risk.shell-untrusted-payload' : 'cue.risk.susfactor-bypass',
		tier: 2,
		chokePoint: 'dispatch',
		actorSurface: 'desktop-ui',
		subscriptionName: `sub-${index + 1}`,
		managedPolicyRevision: null,
		anchorKind: 'local-file',
		details: { note: `audit-${index + 1}` },
		...overrides,
	};
}

const SCREEN_READY: CueScreenStatus = {
	injection: { state: 'ready', detail: 'Runs on every installed classifier.' },
	susFactor: { enabledAgents: 0, required: false, failMode: 'open' },
};

function makeProps(overrides: Partial<CueSafetyTabProps> = {}): CueSafetyTabProps {
	const balancedConfig = getCueBoundaryPresetConfig('balanced');
	return {
		theme: mockTheme,
		presetState: {
			preset: 'balanced',
			requestedPreset: 'balanced',
			enterpriseMaxPreset: 'power-user',
			clamped: false,
			config: balancedConfig,
			managedPolicyRevision: null,
		},
		screenStatus: SCREEN_READY,
		waivers: [],
		auditEvents: [],
		auditNextCursor: null,
		loading: false,
		error: null,
		nowMs: NOW,
		onRefresh: vi.fn().mockResolvedValue(undefined),
		onSetPreset: vi.fn().mockResolvedValue({
			preset: 'strict',
			requestedPreset: 'strict',
			enterpriseMaxPreset: 'power-user',
			clamped: false,
			config: getCueBoundaryPresetConfig('strict'),
			managedPolicyRevision: null,
		}),
		onRevokeWaiver: vi.fn().mockResolvedValue(null),
		onRevokeAllWaivers: vi.fn().mockResolvedValue([]),
		onLoadMoreAudit: vi.fn().mockResolvedValue(undefined),
		webDesktopOverride: false,
		...overrides,
	};
}

function renderTab(overrides: Partial<CueSafetyTabProps> = {}) {
	const props = makeProps(overrides);
	const view = render(
		<LayerStackProvider>
			<CueSafetyTab {...props} />
		</LayerStackProvider>
	);
	return { ...view, props };
}

describe('CueSafetyTab', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		localStorage.clear();
	});

	it('shows an override with no expiry as having no time limit', () => {
		renderTab({ waivers: [makeWaiver({ scope: 'subscription', expiresAt: null })] });
		expect(screen.getByTestId('waiver-ttl-waiv-1')).toHaveTextContent('No time limit');
	});

	it('says whether outside events are screened', () => {
		const { unmount } = renderTab();
		expect(screen.getByTestId('cue-safety-limit-cards')).toHaveTextContent('Screened');
		unmount();

		renderTab({
			screenStatus: {
				...SCREEN_READY,
				injection: { state: 'unavailable', detail: 'Prompt Guard 2 is not installed.' },
			},
		});
		const cards = screen.getByTestId('cue-safety-limit-cards');
		expect(cards).toHaveTextContent('Held for you');
		expect(cards).toHaveTextContent('Prompt Guard 2 is not installed.');
	});

	it('renders loading skeleton without faking empty counts', () => {
		renderTab({ loading: true, presetState: null });
		expect(screen.getByTestId('cue-safety-loading')).toBeInTheDocument();
		expect(screen.queryByTestId('cue-safety-waivers-empty')).not.toBeInTheDocument();
	});

	it('renders error banner with Retry when policy ledger fails (never shows fake 0 overrides)', () => {
		const { props } = renderTab({ error: 'SQLite policy ledger locked' });
		expect(screen.getByTestId('cue-safety-error')).toBeInTheDocument();
		expect(screen.getByText('SQLite policy ledger locked')).toBeInTheDocument();
		expect(screen.queryByTestId('cue-safety-waivers-empty')).not.toBeInTheDocument();

		fireEvent.click(screen.getByTestId('cue-safety-retry-btn'));
		expect(props.onRefresh).toHaveBeenCalledTimes(1);
	});

	it('switches presets via SegmentedControl and honors enterprise ceilings', async () => {
		const { props } = renderTab({
			presetState: {
				preset: 'balanced',
				requestedPreset: 'balanced',
				enterpriseMaxPreset: 'balanced',
				clamped: false,
				config: getCueBoundaryPresetConfig('balanced'),
				managedPolicyRevision: 4,
			},
		});

		expect(screen.getByTestId('cue-safety-enterprise-ceiling')).toHaveTextContent(
			/max preset capped at balanced/i
		);

		// Attempting to select Power User above managed ceiling is blocked with inline message
		fireEvent.click(screen.getByTestId('cue-safety-preset-control-power-user'));
		expect(props.onSetPreset).not.toHaveBeenCalled();
		expect(screen.getByRole('alert')).toHaveTextContent(/caps Cue boundary presets at "balanced"/i);

		// Switching down to Strict is permitted
		fireEvent.click(screen.getByTestId('cue-safety-preset-control-strict'));
		await waitFor(() => expect(props.onSetPreset).toHaveBeenCalledWith('strict'));
	});

	it('renders active waivers with live TTL, SHA-256 hash-pin badge, single revoke, and Revert All confirmation', async () => {
		const waiver = makeWaiver();
		const { props } = renderTab({ waivers: [waiver] });

		expect(screen.getByTestId('cue-waiver-row-waiv-1')).toBeInTheDocument();
		expect(screen.getByTestId('waiver-ttl-waiv-1')).toHaveTextContent('42m');
		expect(screen.getByTestId('waiver-hash-waiv-1')).toHaveTextContent('SHA-256 a3f9c2d1...');

		// Single revoke
		fireEvent.click(screen.getByTestId('revoke-waiver-waiv-1'));
		await waitFor(() =>
			expect(props.onRevokeWaiver).toHaveBeenCalledWith('waiv-1', expect.any(String))
		);

		// Revert All opens ConfirmModal before calling revokeAllWaivers
		fireEvent.click(screen.getByTestId('revert-all-waivers-btn'));
		expect(screen.getByText('Revert All Safety Overrides')).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Revert All' }));
		await waitFor(() => expect(props.onRevokeAllWaivers).toHaveBeenCalledTimes(1));
	});

	it('keeps History folded until opened, then paginates and filters it via FilterInput and Pager', () => {
		const events = Array.from({ length: 20 }, (_, i) => makeAuditEvent(i));
		renderTab({ auditEvents: events, auditNextCursor: 'cursor-2' });

		// History is folded away until asked for
		expect(screen.queryByTestId('cue-safety-audit-table')).not.toBeInTheDocument();
		fireEvent.click(screen.getByTestId('cue-safety-history-toggle'));

		expect(screen.getByTestId('cue-safety-audit-pager')).toBeInTheDocument();
		expect(screen.getByTestId('cue-safety-audit-pager-label')).toHaveTextContent('1 / 2');

		// Next page
		fireEvent.click(screen.getByTestId('cue-safety-audit-pager-next'));
		expect(screen.getByTestId('cue-safety-audit-pager-label')).toHaveTextContent('2 / 2');

		// Filter narrows to a single receipt and resets page
		fireEvent.change(screen.getByPlaceholderText('Search receipts...'), {
			target: { value: 'rcpt_0003' },
		});
		expect(screen.getByText('rcpt_0003')).toBeInTheDocument();
		expect(screen.queryByTestId('cue-safety-audit-pager')).not.toBeInTheDocument();
	});

	it('enforces isWebDesktop() read-only state for preset writes and Revert All', () => {
		renderTab({
			waivers: [makeWaiver()],
			webDesktopOverride: true,
		});

		expect(screen.getByTestId('cue-safety-web-desktop-banner')).toHaveTextContent(
			/Grant on Desktop or via local maestro-cli/i
		);
		expect(screen.getByTestId('revert-all-waivers-btn')).toBeDisabled();
		// Single-waiver revoke remains active on web-desktop
		expect(screen.getByTestId('revoke-waiver-waiv-1')).not.toBeDisabled();
	});

	it('wires Configure Limits button to open Safety & Boundaries settings', () => {
		const onOpenSafetySettings = vi.fn();
		renderTab({ onOpenSafetySettings });
		fireEvent.click(screen.getByTestId('cue-safety-configure-limits-btn'));
		expect(onOpenSafetySettings).toHaveBeenCalledTimes(1);
	});

	it('says Custom starts from the highest allowed preset, not from per-rule limits', () => {
		renderTab({
			presetState: {
				preset: 'custom',
				requestedPreset: 'custom',
				enterpriseMaxPreset: 'power-user',
				clamped: false,
				config: getCueBoundaryPresetConfig('power-user'),
				managedPolicyRevision: null,
			},
		});

		expect(screen.getByTestId('cue-safety-preset-hint')).toHaveTextContent(
			'Starts from the Power User limits, the highest you may use. Set your own in Settings or cue.yaml.'
		);
		expect(screen.queryByText(/set per rule/i)).not.toBeInTheDocument();
	});

	it('shows only limits that apply at run time, and says cue.yaml values replace them', () => {
		const balanced = getCueBoundaryPresetConfig('balanced');
		renderTab();

		const cards = screen.getByTestId('cue-safety-limit-cards');
		// Global concurrency applies; the preset per-agent number is the approval
		// threshold, not the per-agent default.
		expect(cards).toHaveTextContent(`${balanced.max_global_concurrent} total`);
		expect(cards).toHaveTextContent(`up to ${balanced.max_concurrent} without asking`);
		expect(cards).not.toHaveTextContent(`${balanced.max_concurrent} per agent /`);
		// No Cue code enforces a global runs-per-hour cap, so the card does not claim one.
		expect(cards).not.toHaveTextContent('/hr across all agents');
		expect(screen.getByTestId('cue-safety-limits-footnote')).toHaveTextContent(
			'wherever cue.yaml does not set its own value'
		);
	});
});
