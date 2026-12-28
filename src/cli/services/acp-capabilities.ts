/**
 * What each ACP agent negotiated, for the CLI: read from the file the desktop's
 * capability snapshot store writes. Read-only; only the desktop owns the file.
 */

import * as path from 'path';
import { setAcpRecordSource, type AcpCapabilityRecord } from '../../shared/acp/capabilities';
import { asRecord } from '../../shared/typeGuards';
import { readCapabilitySnapshotsStore } from '../../shared/maestro-lib/store/read-stores';
import { getConfigDir } from './storage';

const CAPABILITY_SNAPSHOTS_FILENAME = 'maestro-agent-capabilities.json';

/**
 * Let capability checks in this process see negotiated capabilities. The file is read
 * at each lookup, and only for an `acp` agent, so `maestro-cli host` sees a new
 * handshake and every other command reads nothing.
 */
export function installAcpRecordSource(): void {
	setAcpRecordSource((snapshotKey) => {
		const stored = readCapabilitySnapshotsStore(
			path.join(getConfigDir(), CAPABILITY_SNAPSHOTS_FILENAME)
		);
		if (stored.status !== 'ok') return undefined;
		// `mergeAgentCapabilities()` takes only `true` from it, so a damaged record grants nothing.
		return asRecord(asRecord(stored.data.snapshots)?.[snapshotKey])?.acp as
			| AcpCapabilityRecord
			| undefined;
	});
}
