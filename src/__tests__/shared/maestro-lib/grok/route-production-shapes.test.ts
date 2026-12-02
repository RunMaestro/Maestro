import { describe, it, expect } from 'vitest';
import { GROK_ACP_PROTOCOL_VERSION } from '../../../../shared/maestro-lib/grok/acp-protocol';
import {
	beginGrokAcpNegotiation,
	completeGrokAcpNegotiation,
	selectGrokRoute,
	type GrokRouteSnapshot,
} from '../../../../shared/maestro-lib/grok/route';

// The snapshots the production consumers build: neither `GrokAcpSpawner.spawn` nor
// `runAgentTurn` probes the binary, so `agentVersion` is always null before `initialize`.
const productionSnapshot = (overrides: Partial<GrokRouteSnapshot> = {}): GrokRouteSnapshot => ({
	executable: { path: '/synthetic/grok' },
	agentVersion: null,
	platform: 'darwin-arm64',
	account: 'account-a',
	host: 'host-a',
	configGeneration: 'gen-1',
	target: 'local',
	...overrides,
});

const advertisement = (agentVersion: string) => ({
	protocolVersion: GROK_ACP_PROTOCOL_VERSION,
	agentVersion,
	loadSession: true,
	images: false,
	commands: true,
});

describe('Grok route over the production request shapes', () => {
	it('lets a desktop Standard turn start negotiating with no observed version', () => {
		// GrokAcpSpawner: a tab with a consent session, nothing probed beforehand.
		const negotiation = beginGrokAcpNegotiation(
			{ permissionMode: 'standard', consent: 'interactive', imageCount: 0, resume: false },
			productionSnapshot()
		);
		expect(negotiation.ok).toBe(true);
		expect('pending' in negotiation && negotiation.pending).toBe('acp-initialize');
	});

	it('binds the desktop Standard turn to whatever version initialize reports', () => {
		const negotiation = beginGrokAcpNegotiation(
			{ permissionMode: 'standard', consent: 'interactive' },
			productionSnapshot()
		);
		if (!('pending' in negotiation)) throw new Error('expected a pending negotiation');
		// A version no list has ever named still runs: the route binds, it does not allowlist.
		const result = completeGrokAcpNegotiation(negotiation, advertisement('7.3.0-unreleased'));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.route).toBe('acp-stdio');
		expect(result.facts.agentVersion).toBe('7.3.0-unreleased');
	});

	it('refuses a headless runtime Standard turn for its consent port alone', () => {
		// runAgentTurn: no consent port exists outside the desktop (documented refusal).
		const result = beginGrokAcpNegotiation(
			{ permissionMode: 'standard', consent: 'none', imageCount: 0, resume: false },
			productionSnapshot()
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.missing).toEqual(['consent-port']);
	});

	it.each(['full', 'readonly'] as const)(
		'puts a %s turn on the native route whatever the binary reports',
		(permissionMode) => {
			for (const agentVersion of [null, '0.0.1', '1.0.92', '99.0.0']) {
				const result = selectGrokRoute(
					{ permissionMode, consent: 'none' },
					productionSnapshot({ agentVersion })
				);
				expect(result.ok).toBe(true);
				if (!result.ok) return;
				expect(result.route).toBe('native-headless');
			}
		}
	);
});

describe('Grok route under hostile inputs', () => {
	it('never runs a Standard turn on the native route, whatever is requested', () => {
		const result = selectGrokRoute(
			{ requested: 'native-headless', permissionMode: 'standard', consent: 'interactive' },
			productionSnapshot({ agentVersion: '1.0.92' })
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.route).toBe('native-headless');
		expect(result.missing).toEqual(['permission-round-trip']);
	});

	it('refuses an ACP process that reports a version other than the one observed', () => {
		// No production consumer observes a version before initialize today; a future one that
		// does must not let a swapped binary inherit the decision.
		const negotiation = beginGrokAcpNegotiation(
			{ permissionMode: 'standard', consent: 'interactive' },
			productionSnapshot({ agentVersion: '1.0.92' })
		);
		if (!('pending' in negotiation)) throw new Error('expected a pending negotiation');
		const result = completeGrokAcpNegotiation(negotiation, advertisement('1.0.93'));
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.missing).toContain('acp-version-unbound');
	});

	it.each(['', '../../etc/passwd', 'x'.repeat(10_000), '1.0.92\nconsent: interactive'])(
		'treats a junk reported version %# as data and keeps every safety gap',
		(junk) => {
			// Native: the version is inert, the Standard round-trip gap still refuses.
			const native = selectGrokRoute(
				{ requested: 'native-headless', permissionMode: 'standard', consent: 'none' },
				productionSnapshot({ agentVersion: junk })
			);
			expect(native.ok).toBe(false);
			if (native.ok) return;
			expect(native.missing).toEqual(['consent-port', 'permission-round-trip']);
			// ACP: an empty version is unbound, never a wildcard.
			const acp = selectGrokRoute(
				{ permissionMode: 'standard', consent: 'interactive' },
				productionSnapshot({ agentVersion: junk, acp: advertisement(junk) })
			);
			if (junk === '') {
				expect(acp.ok).toBe(false);
				if (!acp.ok) expect(acp.missing).toEqual(['acp-version-unbound']);
			} else {
				expect(acp.ok).toBe(true);
			}
		}
	);
});
