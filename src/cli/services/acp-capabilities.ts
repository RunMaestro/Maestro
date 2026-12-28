/**
 * What each ACP agent negotiated, for the CLI: read from the file the desktop's
 * capability snapshot store writes. Read-only; only the desktop owns the file.
 */

import * as path from 'path';
import {
	acpSnapshotKey,
	setAcpRecordSource,
	type AcpCapabilityRecord,
	type AcpModeChoice,
	type CapabilityAgent,
} from '../../shared/acp/capabilities';
import { reportAcpCapabilities, type AcpCapabilityReport } from '../../shared/acp/connection-check';
import { asRecord, isFiniteNumber } from '../../shared/typeGuards';
import { readCapabilitySnapshotsStore } from '../../shared/maestro-lib/store/read-stores';
import { getConfigDir } from './storage';

const CAPABILITY_SNAPSHOTS_FILENAME = 'maestro-agent-capabilities.json';

function readSnapshot(snapshotKey: string): Record<string, unknown> | undefined {
	const stored = readCapabilitySnapshotsStore(
		path.join(getConfigDir(), CAPABILITY_SNAPSHOTS_FILENAME)
	);
	return stored.status === 'ok'
		? asRecord(asRecord(stored.data.snapshots)?.[snapshotKey])
		: undefined;
}

/**
 * Let capability checks in this process see negotiated capabilities. The file is read
 * at each lookup, and only for an `acp` agent, so `maestro-cli host` sees a new
 * handshake and every other command reads nothing.
 */
export function installAcpRecordSource(): void {
	// `mergeAgentCapabilities()` takes only `true` from it, so a damaged record grants nothing.
	setAcpRecordSource((key) => readSnapshot(key)?.acp as AcpCapabilityRecord | undefined);
}

/** What `show agent` tells about an ACP agent. */
export interface AcpAgentReport {
	capabilities: AcpCapabilityReport;
	/** Ids of the models and the modes its last session offered. */
	models: readonly string[];
	modes: readonly AcpModeChoice[];
	/** When the agent last said this, in Unix ms, to the hour. Null when the file does not tell. */
	readAt: number | null;
}

/**
 * What this agent reported under the settings it has now. Null before its first connection,
 * and for an agent that another machine runs, because that machine keeps the record.
 */
export function readAcpAgentReport(agent: CapabilityAgent): AcpAgentReport | null {
	const key = acpSnapshotKey(agent);
	const snapshot = key ? readSnapshot(key) : undefined;
	const record = asRecord(snapshot?.acp);
	const negotiated = asRecord(record?.negotiated);
	if (!negotiated) return null;
	const observed = (asRecord(record?.observed) ?? {}) as AcpCapabilityRecord['observed'];
	return {
		capabilities: reportAcpCapabilities({
			negotiated: negotiated as AcpCapabilityRecord['negotiated'],
			observed,
		}),
		models: observed.models ?? [],
		modes: observed.modes ?? [],
		readAt: isFiniteNumber(snapshot?.lastProbedAt) ? snapshot.lastProbedAt : null,
	};
}
