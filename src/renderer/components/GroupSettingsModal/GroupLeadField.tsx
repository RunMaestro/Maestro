/**
 * GroupLeadField - the Group Lead picker in Group Settings (`Group.leadAgentId`,
 * `src/shared/groupLead.ts`).
 *
 * Like the pill label, it is about the group and not about its agents: it is
 * saved with the group, never copied into a new agent, never published. The
 * picker offers the group's own members only, because a lead that is not a
 * member is honored by nothing.
 *
 * Picking a lead is the whole configuration: the Group Lead rule
 * (`GROUP_LEAD_REACH` in `src/shared/peerAgents.ts`) wires the lead to its team
 * and to the other leads, with no grant to switch on.
 */

import { useMemo } from 'react';
import { Award } from 'lucide-react';
import { useSessionStore } from '../../stores/sessionStore';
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
				The gateway of {groupName}. Its members can consult the lead, and the lead can consult and
				delegate to them and to the leads of groups nested in {groupName}. Leads can consult one
				another. An @mention of the group still reaches every member.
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
		</div>
	);
}
