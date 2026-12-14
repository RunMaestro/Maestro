/**
 * @file bridgeDenyList.test.ts
 * @description The bridge's remote method inventory refuses rolling the host back.
 *
 * rc's bridge is an exact allowlist: a channel is reachable from a web client only when the
 * inventory names it, and host lifecycle channels are deliberately absent. Rolling back replaces
 * the host's app with an OLDER build, which can reopen vulnerabilities a later release closed, so
 * only the person at the desktop (or its CLI) may run it.
 */

import { describe, it, expect } from 'vitest';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
	isRemoteSettingWritable,
	remoteDeniedChannelError,
} from '../../../../main/web-server/handlers/bridgeDenyList';

describe('remote method inventory', () => {
	it('allows remote clients to record seen discovery tips', () => {
		expect(isRemoteMethodAllowed('settings:markDidYouKnowTipSeen')).toBe(true);
	});
	it('allows web-desktop file explorer remote tree listing methods', () => {
		expect(isRemoteMethodAllowed('fs:listTreeRemote')).toBe(true);
		expect(isRemoteMethodAllowed('fs:listTreeBatchRemote')).toBe(true);
	});
	it('lets a browser client close, raise, and follow the Curtains', () => {
		for (const channel of ['curtains:getState', 'curtains:setClosed', 'curtains:toggle']) {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		}
		expect(isRemoteEventAllowed('curtains:changed')).toBe(true);
	});
	it.each(['updates:rollback', 'webLogin:createUser', 'promptLinks:create'])(
		'refuses %s',
		(channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(false);
		}
	);

	it('names the channel in its refusal', () => {
		expect(remoteDeniedChannelError('updates:rollback')).toContain('updates:rollback');
	});

	it('blocks remote settings:set writes to crewSettings so desktop-only path overrides cannot be bypassed', () => {
		expect(isRemoteSettingWritable('crewSettings')).toBe(false);
		expect(isRemoteSettingWritable('crewSettingsOverride')).toBe(false);
		expect(isRemoteSettingWritable('crewSettings.configDirOverride')).toBe(false);
	});

	describe('Cue policy & SusFactor remote security split (PM-04)', () => {
		it.each([
			'cuePolicy:listRules',
			'cuePolicy:evaluateConfig',
			'cuePolicy:listWaivers',
			'cuePolicy:listAudit',
			'cuePolicy:queryAudit',
			'cuePolicy:getPreset',
			'cuePolicy:grantTier1Waiver',
			'cuePolicy:revokeWaiver',
			'cuePolicy:listEscalations',
			'cuePolicy:abortEscalation',
			'cueSusFactor:listBlocks',
		])('allows remote-safe channel %s', (channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		});

		it.each([
			'cuePolicy:grantWaiver',
			'cuePolicy:batchGrantWaivers',
			'cuePolicy:revokeAllWaivers',
			'cuePolicy:approveEscalation',
			'cuePolicy:setPreset',
			'cueSusFactor:allowBlock',
			'cueSusFactor:dismissBlock',
		])('denies Desktop/CLI-only mutating channel %s from remote web-desktop', (channel) => {
			expect(isRemoteMethodAllowed(channel)).toBe(false);
		});

		it.each(['cuePolicy:escalationOpened', 'cuePolicy:escalationResolved'])(
			'allows escalation push event %s for remote display',
			(eventChannel) => {
				expect(isRemoteEventAllowed(eventChannel)).toBe(true);
			}
		);

		it('prevents remote clients from mutating cueBoundaryPreset via settings:set', () => {
			expect(isRemoteSettingWritable('cueBoundaryPreset')).toBe(false);
		});
	});
});
