// Remove group command - delete a group from the Maestro desktop app.
//
// Deleting a group never deletes the agents inside it; the desktop ungroups
// any members (clears their groupId) and then removes the group. To guard
// against accidentally scattering a populated group from the command line,
// this refuses a non-empty group unless `--force` is passed.

import { resolveGroupId, getSessionsByGroup, readGroups } from '../services/storage';
import { formatSuccess } from '../output/formatter';
import { failCommand, runDesktopCommand } from '../services/session-command';
import { errorText } from '../../shared/serializeError';

interface RemoveGroupOptions {
	force?: boolean;
	json?: boolean;
}

export async function removeGroup(groupId: string, options: RemoveGroupOptions): Promise<void> {
	// Resolve group ID (supports partial match)
	let resolvedGroupId: string;
	try {
		resolvedGroupId = resolveGroupId(groupId);
	} catch (error) {
		return failCommand(errorText(error), options.json);
	}

	// Capture the name before deletion so we can report it afterward.
	const groupName = readGroups().find((g) => g.id === resolvedGroupId)?.name;

	// Guard: refuse to scatter a populated group unless --force
	const members = getSessionsByGroup(resolvedGroupId);
	if (members.length > 0 && !options.force) {
		return failCommand(
			`Group "${resolvedGroupId}" has ${members.length} agent(s). Move them out first, or pass --force to ungroup and delete.`,
			options.json
		);
	}

	await runDesktopCommand<{
		type: string;
		success: boolean;
		groupId?: string;
		error?: string;
	}>({
		payload: { type: 'delete_group', groupId: resolvedGroupId },
		responseType: 'delete_group_result',
		json: options.json,
		errorStyle: 'formatted',
		fallbackError: 'Failed to remove group',
		onSuccess: () => {
			if (options.json) {
				console.log(
					JSON.stringify({ success: true, groupId: resolvedGroupId, ungrouped: members.length })
				);
			} else {
				console.log(
					formatSuccess(`Removed group ${groupName ? `"${groupName}" ` : ''}${resolvedGroupId}`)
				);
				if (members.length > 0) {
					console.log(`  Ungrouped ${members.length} agent(s)`);
				}
			}
		},
	});
}
