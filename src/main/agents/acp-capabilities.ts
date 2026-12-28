/**
 * Keeps what each ACP agent reported about itself, one capability snapshot per launch
 * identity. The snapshot store saves it and broadcasts it to every client, so nothing
 * here writes a file or sends IPC.
 */

import {
	acpLaunchId,
	deriveAcpCapabilities,
	setAcpRecordSource,
	type AcpCapabilityRecord,
	type AcpLaunchSettings,
	type AcpObservedSession,
} from '../../shared/acp/capabilities';
import { getAcpPreset } from '../../shared/acp/presets';
import { canonicalJson } from '../../shared/canonicalJson';
import { capabilitySnapshots } from './capability-snapshot';

/** How far the time of a record may lag behind the last handshake that repeated it. */
const READ_TIME_PRECISION_MS = 60 * 60 * 1000;

/** Let every capability check in this process see what each ACP agent negotiated. */
export function installAcpRecordSource(): void {
	setAcpRecordSource((snapshotKey) => capabilitySnapshots.get(snapshotKey)?.acp);
}

/** What the agent with these launch settings last reported, if it ever ran. */
export function getAcpCapabilityRecord(
	settings: AcpLaunchSettings,
	remoteId?: string | null
): AcpCapabilityRecord | undefined {
	return capabilitySnapshots.get(acpLaunchId(settings), remoteId)?.acp;
}

/**
 * Record a handshake, and what its session has shown so far. Call it again as the
 * session shows more, each time with everything THIS session showed. A field left out
 * keeps what an earlier session showed, except `modes`: without them Read-Only is off.
 * A call that changes nothing writes nothing, except once an hour, so that `lastProbedAt`
 * tells when the agent last said this.
 *
 * The record says what to offer. It does not enforce anything: a read-only turn must
 * still set the mode on its live session, and refuse to run when that fails.
 */
export function recordAcpCapabilities(
	settings: AcpLaunchSettings,
	initializeResult: unknown,
	observed: AcpObservedSession = {},
	remoteId?: string | null
): AcpCapabilityRecord {
	const launchId = acpLaunchId(settings);
	const previous = capabilitySnapshots.get(launchId, remoteId);
	const news = Object.entries(observed).filter(([, value]) => value !== undefined);
	const seen: AcpObservedSession = {
		...previous?.acp?.observed,
		// Modes decide Read-Only, so an earlier session's list never vouches for this one.
		modes: undefined,
		...Object.fromEntries(news),
	};
	const record: AcpCapabilityRecord = {
		negotiated: deriveAcpCapabilities(
			initializeResult,
			seen,
			getAcpPreset(settings.acpPresetId)?.readOnlyModeId
		),
		observed: seen,
	};
	if (
		previous?.status === 'ok' &&
		previous.acp &&
		Date.now() - previous.lastProbedAt < READ_TIME_PRECISION_MS &&
		canonicalJson(previous.acp) === canonicalJson(record)
	) {
		return previous.acp;
	}
	capabilitySnapshots.markOk(launchId, { acp: record }, remoteId);
	return record;
}
