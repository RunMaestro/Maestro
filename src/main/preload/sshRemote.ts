/**
 * Preload API for SSH remote operations
 *
 * Provides the window.maestro.sshRemote namespace for:
 * - SSH remote configuration management
 * - SSH connection testing
 * - SSH config file parsing
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { SshReachabilityEvent } from '../../shared/sshConnection';
import type { SshRemoteConfig } from '../../shared/types';

export type { SshRemoteConfig };

/**
 * SSH config host entry
 */
export interface SshConfigHost {
	host: string;
	hostName?: string;
	port?: number;
	user?: string;
	identityFile?: string;
	proxyJump?: string;
}

/**
 * Creates the SSH remote API object for preload exposure
 */
export function createSshRemoteApi() {
	return {
		saveConfig: (config: {
			id?: string;
			name?: string;
			host?: string;
			port?: number;
			username?: string;
			privateKeyPath?: string;
			remoteEnv?: Record<string, string>;
			enabled?: boolean;
			useSshConfig?: boolean;
			sshConfigHost?: string;
			federation?: boolean;
		}) => ipcRenderer.invoke('ssh-remote:saveConfig', config),

		deleteConfig: (id: string) => ipcRenderer.invoke('ssh-remote:deleteConfig', id),

		getConfigs: (): Promise<{
			success: boolean;
			configs?: SshRemoteConfig[];
			error?: string;
		}> => ipcRenderer.invoke('ssh-remote:getConfigs'),

		getDefaultId: () => ipcRenderer.invoke('ssh-remote:getDefaultId'),

		setDefaultId: (id: string | null) => ipcRenderer.invoke('ssh-remote:setDefaultId', id),

		test: (configOrId: string | SshRemoteConfig, agentCommand?: string) =>
			ipcRenderer.invoke('ssh-remote:test', configOrId, agentCommand),

		/** Remotes currently confirmed unreachable. */
		getReachability: (): Promise<{
			success: boolean;
			unreachable?: SshReachabilityEvent[];
			error?: string;
		}> => ipcRenderer.invoke('ssh-remote:getReachability'),

		/** Probe a remote now; resolves with whether it answered. */
		checkReachability: (
			remoteId: string
		): Promise<{
			success: boolean;
			reachable?: boolean;
			event?: SshReachabilityEvent;
			error?: string;
		}> => ipcRenderer.invoke('ssh-remote:checkReachability', remoteId),

		/** Fires once when a remote is confirmed unreachable and once when it returns. */
		onReachability: (callback: (event: SshReachabilityEvent) => void): (() => void) =>
			subscribeIpc('ssh-remote:reachability', callback),

		getSshConfigHosts: (): Promise<{
			success: boolean;
			hosts: SshConfigHost[];
			error?: string;
			configPath: string;
		}> => ipcRenderer.invoke('ssh-remote:getSshConfigHosts'),
	};
}

export type SshRemoteApi = ReturnType<typeof createSshRemoteApi>;
