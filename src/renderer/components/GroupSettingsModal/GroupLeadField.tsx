/**
 * GroupLeadField - the Group Lead picker in Group Settings (`Group.leadAgentId`,
 * `src/shared/groupLead.ts`).
 *
 * Like the pill label, it is about the group and not about its agents: it is
 * saved with the group, never copied into a new agent, never published. The
 * picker offers the group's own members only, because a lead that is not a
 * member is honored by nothing.
 *
 * A lead reaches its team through its own "Peers in my group" grant. When the
 * picked lead has none, the field says so and offers to switch it on. That
 * writes the AGENT at once (the same write `update-agent --group-peers rw`
 * makes); it never happens as a side effect of picking.
 */

import { useMemo } from 'react';
import { Award } from 'lucide-react';
import { hasAnyPeerAccess, PEER_GRANT_LABELS } from '../../../shared/peerAgents';
import { updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import type { Theme } from '../../types';
import { FormFieldLabel } from '../ui/FormFieldLabel';
import { ThemedSelect, type ThemedSelectOption } from '../shared/ThemedSelect';

const NO_LEAD = '';

export interface GroupLeadFieldProps {
	theme: Theme;
	groupId: string;
	groupName: string;
	/** The picked lead, or undefined for none. Saved with the group. */
	value: string | undefined;
	onChange: (leadAgentId: string | undefined) => void;
}

export function GroupLeadField({
	theme,
	groupId,
	groupName,
	value,
	onChange,
}: GroupLeadFieldProps) {
	const sessions = useSessionStore((s) => s.sessions);
	const members = useMemo(
		() =>
			sessions
				.filter((agent) => agent.groupId === groupId && agent.toolType !== 'terminal')
				.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
		[sessions, groupId]
	);
	const lead = value ? members.find((agent) => agent.id === value) : undefined;

	const options: ThemedSelectOption[] = [
		{ value: NO_LEAD, label: 'No lead' },
		// A stored lead that has left the group stays visible, so it can be cleared.
		...(value && !lead ? [{ value, label: 'Not in this group any more' }] : []),
		...members.map((agent) => ({ value: agent.id, label: agent.name })),
	];

	const leadReachesTeam = !!lead?.groupPeerAccess && hasAnyPeerAccess(lead.groupPeerAccess);

	return (
		<div data-testid="group-settings-lead">
			<FormFieldLabel theme={theme} htmlFor="group-settings-lead-select">
				<span className="inline-flex items-center gap-1.5">
					<Award className="w-3 h-3" />
					Group Lead
				</span>
			</FormFieldLabel>
			<ThemedSelect
				id="group-settings-lead-select"
				aria-label="Group Lead"
				theme={theme}
				value={value ?? NO_LEAD}
				options={options}
				filterable={members.length > 8}
				onChange={(next) => onChange(next || undefined)}
			/>
			<p className="mt-1 text-xs" style={{ color: theme.colors.textDim }}>
				The gateway of {groupName}. Agents with the "{PEER_GRANT_LABELS.lead}" grant reach the lead
				of every group, and a parent group's lead reaches it through "{PEER_GRANT_LABELS.subLead}".
				An @mention of the group still reaches every member.
			</p>
			{value && !lead && (
				<p
					className="mt-1 text-xs"
					style={{ color: theme.colors.warning }}
					data-testid="group-settings-lead-gone"
				>
					That agent is no longer in {groupName}, so the group has no lead. Pick another member or
					No lead.
				</p>
			)}
			{lead && !leadReachesTeam && (
				<p
					className="mt-1 text-xs"
					style={{ color: theme.colors.warning }}
					data-testid="group-settings-lead-no-team"
				>
					{lead.name} cannot reach its team: its "{PEER_GRANT_LABELS.group}" grant is off.{' '}
					<button
						type="button"
						className="underline hover:opacity-80"
						style={{ color: theme.colors.accent }}
						onClick={() =>
							updateSessionWith(lead.id, (agent) => ({
								...agent,
								groupPeerAccess: { read: true, write: true },
							}))
						}
					>
						Let {lead.name} consult and delegate to {groupName}
					</button>
				</p>
			)}
		</div>
	);
}
