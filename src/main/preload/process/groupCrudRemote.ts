import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';
import type { GroupAppearance, GroupUpdateRequest } from '../../../shared/groupAppearance';
import type {
	GroupSettingsUpdateRequest,
	GroupSettingsUpdateResult,
} from '../../../shared/groupSettingsUpdate';

export function createGroupCrudRemoteApi() {
	return {
		/** Subscribe to remote create group from web interface */
		onRemoteCreateGroup: (
			callback: (
				name: string,
				emoji: string | undefined,
				parentGroupId: string | undefined,
				appearance: GroupAppearance,
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpc<Parameters<typeof callback>>(
				'remote:createGroup',
				(name, emoji, parentGroupId, appearance, responseChannel) => {
					callback(name, emoji, parentGroupId, appearance ?? {}, responseChannel);
				}
			),

		/** Send response for remote create group */
		sendRemoteCreateGroupResponse: (
			responseChannel: string,
			result: { id: string } | null
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote rename group from web interface */
		onRemoteRenameGroup: (
			callback: (groupId: string, name: string, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:renameGroup', callback),

		/** Send response for remote rename group */
		sendRemoteRenameGroupResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/** Subscribe to remote group updates (name / appearance / parent). */
		onRemoteUpdateGroup: (
			callback: (groupId: string, update: GroupUpdateRequest, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:updateGroup', callback),

		/** Send response for remote update group */
		sendRemoteUpdateGroupResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/**
		 * Subscribe to remote writes of a group's Group Settings profile and pill
		 * label. Uses request-response pattern with a unique responseChannel; the
		 * reply is the stored profile and, for a publish, what it reached.
		 */
		onRemoteUpdateGroupSettings: (
			callback: (
				groupId: string,
				request: GroupSettingsUpdateRequest,
				responseChannel: string
			) => void
		): (() => void) => subscribeIpc('remote:updateGroupSettings', callback),

		/**
		 * Send response for remote update group settings
		 */
		sendRemoteUpdateGroupSettingsResponse: (
			responseChannel: string,
			result: GroupSettingsUpdateResult
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote delete group from web interface (fire-and-forget) */
		onRemoteDeleteGroup: (callback: (groupId: string) => void): (() => void) =>
			subscribeIpc('remote:deleteGroup', callback),

		/** Subscribe to remote move session to group from web interface */
		onRemoteMoveSessionToGroup: (
			callback: (sessionId: string, groupId: string | null, responseChannel: string) => void
		): (() => void) => subscribeIpc('remote:moveSessionToGroup', callback),

		/** Send response for remote move session to group */
		sendRemoteMoveSessionToGroupResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},
	};
}
