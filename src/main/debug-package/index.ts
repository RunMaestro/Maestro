/**
 * Debug Package Generator
 *
 * Creates a comprehensive debug/support package containing sanitized system state,
 * configurations, logs, and session metadata for bug analysis.
 *
 * Privacy guarantees:
 * - NO API keys, tokens, or passwords
 * - NO conversation content (user messages, AI responses)
 * - NO personal file contents
 * - All file paths sanitized (usernames replaced with ~)
 *
 * The collectors redact as they go. The secret screen then reads the finished
 * contents as a second check before anything is written: a credential a
 * collector missed stops the package (no zip) unless the caller passed
 * `allowSecrets`.
 */

import { collectSystemInfo, SystemInfo } from './collectors/system';
import { collectSettings, SanitizedSettings } from './collectors/settings';
import { collectAgents, AgentsInfo } from './collectors/agents';
import { collectExternalTools, ExternalToolsInfo } from './collectors/external-tools';
import { collectGroups, GroupInfo } from './collectors/groups';
import { collectSessions, DebugSessionInfo } from './collectors/sessions';
import { collectProcesses, ProcessInfo } from './collectors/processes';
import { collectLogs, LogsInfo } from './collectors/logs';
import { collectErrors, ErrorsInfo } from './collectors/errors';
import { collectWebServer, WebServerInfo } from './collectors/web-server';
import { collectStorage, StorageInfo } from './collectors/storage';
import { collectGroupChats, GroupChatInfo } from './collectors/group-chats';
import { collectBatchState, BatchStateInfo } from './collectors/batch-state';
import {
	collectWindowsDiagnostics,
	WindowsDiagnosticsInfo,
} from './collectors/windows-diagnostics';
import { collectVoiceRuntime } from './collectors/voice-runtime';
import { createZipPackage, PackageContents, serializePackageEntry } from './packager';
import { screenForSecrets } from '../local-models/secret-screen';
import { secretScreenRefusal, type SecretScreenFields } from '../../shared/secretScan';
import type { AutoRunSnapshotResult } from './autorun-snapshots';
import { logger } from '../utils/logger';
import { errorText } from '../../shared/serializeError';
import { AgentDetector } from '../agents';
import { ProcessManager } from '../process-manager';
import { WebServer } from '../web-server';
import Store from 'electron-store';
import type { DebugPackageOptions } from '../../shared/debugPackage';

export type { DebugPackageOptions };

export interface DebugPackageResult extends SecretScreenFields {
	success: boolean;
	path?: string; // Path to the generated zip file
	error?: string;
	filesIncluded: string[]; // List of files in the package
	totalSizeBytes: number;
	/** The caller's destination picker returned nothing (a cancelled save dialog). */
	cancelled?: boolean;
}

/**
 * Where the zip goes: a directory, or a function that picks one. The function
 * form is called only AFTER the secret screen passes, so a save dialog is never
 * raised for a package that is about to be refused. It returns null to cancel.
 */
export type DebugPackageDestination = string | (() => Promise<string | null>);

export interface DebugPackageDependencies {
	getAgentDetector: () => AgentDetector | null;
	getProcessManager: () => ProcessManager | null;
	getWebServer: () => WebServer | null;
	settingsStore: Store<any>;
	sessionsStore: Store<any>;
	groupsStore: Store<any>;
	bootstrapStore?: Store<any>;
	/**
	 * Ask the app windows for their Auto Run snapshots. Called only when the
	 * Auto Run section is on and the caller passed no `autoRunSnapshots`, so a
	 * package main builds on its own carries the same state the desktop's does.
	 * The desktop's own path always passes snapshots and leaves this unset.
	 */
	requestAutoRunSnapshots?: () => Promise<AutoRunSnapshotResult>;
}

/**
 * Generate a debug package containing sanitized diagnostic information.
 * The package is saved as a zip file to the specified output directory.
 */
export async function generateDebugPackage(
	destination: DebugPackageDestination,
	deps: DebugPackageDependencies,
	options?: DebugPackageOptions
): Promise<DebugPackageResult> {
	const opts = {
		includeLogs: true,
		includeErrors: true,
		includeSessions: true,
		includeGroupChats: true,
		includeBatchState: true,
		...options,
	};

	const filesIncluded: string[] = [];
	const contents: Partial<PackageContents> = {};
	const errors: string[] = [];

	logger.info('Starting debug package generation', 'DebugPackage');

	const collectSection = async <K extends keyof PackageContents>(
		fileName: K,
		errorKey: string,
		logLabel: string,
		collect: () => PackageContents[K] | Promise<PackageContents[K]>
	): Promise<void> => {
		try {
			contents[fileName] = await collect();
			filesIncluded.push(fileName);
		} catch (error) {
			errors.push(`${errorKey}: ${errorText(error)}`);
			logger.error(`Failed to collect ${logLabel}`, 'DebugPackage', error);
		}
	};

	await collectSection('system-info.json', 'system-info', 'system info', () => collectSystemInfo());
	await collectSection('settings.json', 'settings', 'settings', () =>
		collectSettings(deps.settingsStore, deps.bootstrapStore)
	);
	await collectSection('agents.json', 'agents', 'agent info', () =>
		collectAgents(deps.getAgentDetector())
	);
	await collectSection('external-tools.json', 'external-tools', 'external tools info', () =>
		collectExternalTools()
	);
	await collectSection(
		'windows-diagnostics.json',
		'windows-diagnostics',
		'Windows diagnostics',
		() => collectWindowsDiagnostics()
	);
	// A Cappella voice runtime state (always included). The self-test runs only
	// when the Encore Feature is on, so a package built with voice switched off
	// loads no native runtime; the static runtime table is reported either way.
	// No model and no audio device is touched in either case.
	await collectSection('voice-runtime.json', 'voice-runtime', 'voice runtime info', () =>
		collectVoiceRuntime(deps.settingsStore)
	);
	await collectSection('groups.json', 'groups', 'groups', () => collectGroups(deps.groupsStore));
	if (opts.includeSessions) {
		await collectSection('sessions.json', 'sessions', 'sessions', () =>
			collectSessions(deps.sessionsStore)
		);
	}
	await collectSection('processes.json', 'processes', 'processes', () =>
		collectProcesses(deps.getProcessManager())
	);
	if (opts.includeLogs) {
		await collectSection('logs.json', 'logs', 'logs', () => collectLogs(500));
	}
	if (opts.includeErrors) {
		await collectSection('errors.json', 'errors', 'errors', () =>
			collectErrors(deps.sessionsStore)
		);
	}
	await collectSection('web-server.json', 'web-server', 'web server info', () =>
		collectWebServer(deps.getWebServer())
	);
	await collectSection('storage-info.json', 'storage-info', 'storage info', () =>
		collectStorage(deps.bootstrapStore)
	);
	if (opts.includeGroupChats) {
		await collectSection('group-chats.json', 'group-chats', 'group chats', () =>
			collectGroupChats()
		);
	}
	if (opts.includeBatchState) {
		await collectSection('batch-state.json', 'batch-state', 'batch state', async () =>
			collectBatchState(opts.autoRunSnapshots ?? (await deps.requestAutoRunSnapshots?.()))
		);
	}

	// Add collection errors to the package if any occurred
	if (errors.length > 0) {
		contents['collection-errors.json'] = {
			timestamp: Date.now(),
			errors,
		};
		filesIncluded.push('collection-errors.json');
	}

	// Secret screen. Always the pattern scan; the model pass only when the
	// `secret-screen` task has a model. A finding writes nothing.
	if (opts.allowSecrets !== true) {
		const screen = await screenForSecrets(
			Object.entries(contents)
				.filter(([, data]) => data !== undefined)
				.map(([filename, data]) => ({ source: filename, text: serializePackageEntry(data) }))
		);
		if (screen.findings.length > 0) {
			logger.warn(
				`Debug package not written: ${screen.findings.length} possible secret(s) found`,
				'DebugPackage'
			);
			return {
				...secretScreenRefusal(screen.findings, 'the support package', screen.note),
				filesIncluded: [],
				totalSizeBytes: 0,
			};
		}
	}

	const outputDir = typeof destination === 'string' ? destination : await destination();
	if (!outputDir) {
		return { success: false, cancelled: true, filesIncluded: [], totalSizeBytes: 0 };
	}

	// Create the zip package
	try {
		const result = await createZipPackage(outputDir, contents);
		logger.info(
			`Debug package created: ${result.path} (${result.sizeBytes} bytes)`,
			'DebugPackage'
		);

		return {
			success: true,
			path: result.path,
			filesIncluded,
			totalSizeBytes: result.sizeBytes,
		};
	} catch (error) {
		const errMsg = errorText(error);
		logger.error('Failed to create debug package', 'DebugPackage', error);

		return {
			success: false,
			error: errMsg,
			filesIncluded: [],
			totalSizeBytes: 0,
		};
	}
}

/**
 * Preview what will be included in the debug package.
 * Returns categories and approximate sizes.
 */
export function previewDebugPackage(): {
	categories: Array<{
		id: string;
		name: string;
		included: boolean;
		sizeEstimate: string;
	}>;
} {
	return {
		categories: [
			{ id: 'system', name: 'System Information', included: true, sizeEstimate: '< 1 KB' },
			{ id: 'settings', name: 'Settings', included: true, sizeEstimate: '< 5 KB' },
			{ id: 'agents', name: 'Agent Configurations', included: true, sizeEstimate: '< 2 KB' },
			{ id: 'externalTools', name: 'External Tools', included: true, sizeEstimate: '< 2 KB' },
			{
				id: 'windowsDiagnostics',
				name: 'Windows Diagnostics',
				included: true,
				sizeEstimate: '< 10 KB',
			},
			{ id: 'sessions', name: 'Session Metadata', included: true, sizeEstimate: '~10-50 KB' },
			{ id: 'logs', name: 'System Logs', included: true, sizeEstimate: '~50-200 KB' },
			{ id: 'errors', name: 'Error States', included: true, sizeEstimate: '< 10 KB' },
			{ id: 'webServer', name: 'Web Server State', included: true, sizeEstimate: '< 2 KB' },
			{ id: 'storage', name: 'Storage Info', included: true, sizeEstimate: '< 2 KB' },
			{ id: 'groupChats', name: 'Group Chat Metadata', included: true, sizeEstimate: '< 5 KB' },
			{ id: 'batchState', name: 'Auto Run State', included: true, sizeEstimate: '< 5 KB' },
			{
				id: 'voiceRuntime',
				name: 'Voice Runtime and Self-Test',
				included: true,
				sizeEstimate: '< 2 KB',
			},
		],
	};
}

// Re-export types for convenience
export type {
	SystemInfo,
	SanitizedSettings,
	AgentsInfo,
	ExternalToolsInfo,
	WindowsDiagnosticsInfo,
	GroupInfo,
	DebugSessionInfo,
	ProcessInfo,
	LogsInfo,
	ErrorsInfo,
	WebServerInfo,
	StorageInfo,
	GroupChatInfo,
	BatchStateInfo,
};
