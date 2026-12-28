// Shared process-wide CLI runtime singletons and ubiquitous services.
//
// scripts/build-cli.mjs bundles this module into `dist/cli/maestro-cli-shared.cjs`
// and redirects domain chunks' imports of these modules to `__sharedModules` so
// process singletons (`logger`, `verbosity`, `harnessRulesDir`, `storage` caches,
// `maestro-lib` host hooks, `store/io` write queue & schema cache, the ACP record source) NEVER split-brain
// across lazy CLI domain chunks.

import * as loggerMod from '../../../main/utils/logger';
import * as verbosityMod from '../../output/verbosity';
import * as harnessHandoffMod from '../../../shared/harness-rules/handoff';
import * as storageMod from '../../services/storage';
import * as maestroClientMod from '../../services/maestro-client';
import * as notRunningMod from '../../../shared/maestro-lib/client/not-running';
import * as callerRunUnavailableMod from '../../../shared/maestro-lib/client/caller-run-unavailable';
import * as bridgeConnectionMod from '../../../shared/maestro-lib/client/bridge-connection';
import * as maestroLibHostMod from '../../../shared/maestro-lib/host';
import * as storeIoMod from '../../../shared/maestro-lib/store/io';
import * as acpCapabilitiesMod from '../../../shared/acp/capabilities';
import { installAcpRecordSource } from '../../services/acp-capabilities';
import * as formatterMod from '../../output/formatter';
import * as exitCodesMod from '../../exit-codes';

export { ExitCode } from '../../exit-codes';
export const setVerbosity = verbosityMod.setVerbosity;

export const __sharedModules = {
	logger: loggerMod,
	verbosity: verbosityMod,
	harnessHandoff: harnessHandoffMod,
	storage: storageMod,
	maestroClient: maestroClientMod,
	notRunning: notRunningMod,
	callerRunUnavailable: callerRunUnavailableMod,
	bridgeConnection: bridgeConnectionMod,
	maestroLibHost: maestroLibHostMod,
	storeIo: storeIoMod,
	acpCapabilities: acpCapabilitiesMod,
	formatter: formatterMod,
	exitCodes: exitCodesMod,
} as const;

let runtimeInitialized = false;

/**
 * Initialize process-wide CLI runtime singletons once when the first lazy
 * command chunk runs.
 */
export function initCliRuntime(verbosity: { quiet?: boolean; verbose?: boolean }): void {
	if (!runtimeInitialized) {
		runtimeInitialized = true;
		// stdout carries command output (often JSON that scripts parse), so the
		// main-process logger shared with modules like the WakaTime manager must
		// keep its diagnostics on stderr. See #1698.
		loggerMod.logger.routeConsoleToStderr();
		// maestro-p turns this CLI spawns (src/cli/services/agent-spawner.ts)
		// answer Claude's dialogs with the harness rules pack the app stored in
		// the data directory, resolved at each spawn so `--data-dir` is honored.
		harnessHandoffMod.setHarnessRulesDir('default');
		// Capability checks in every chunk see what an ACP agent negotiated.
		installAcpRecordSource();
	}
	verbosityMod.setVerbosity(verbosity);
}
