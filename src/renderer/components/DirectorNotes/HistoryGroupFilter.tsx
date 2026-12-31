/**
 * HistoryGroupFilter - narrows Unified History to one or more Left Bar groups.
 *
 * A pill per chosen group (click its X to drop it), then the Groups button that
 * opens the picker. Fragments, not a wrapper, so the pills wrap together with
 * the search box they sit beside.
 *
 * Mounted only while the search row is open, so the store subscriptions here
 * cost nothing the rest of the time.
 */

import { useEffect, useMemo } from 'react';
import { ChevronDown, FolderTree, X } from 'lucide-react';
import type { Theme } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { FilterableMultiSelect, type FilterableSelectOption } from '../ui/FilterableSelect';
import { agentIdsInGroups } from '../../../shared/groupHierarchy';
import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import { UNGROUPED_ID, UNGROUPED_NAME } from '../../../shared/statsGroupRollup';

interface HistoryGroupFilterProps {
	theme: Theme;
	/** Chosen group ids (or `UNGROUPED_ID`), in the order picked. */
	groupIds: string[];
	onChange: (groupIds: string[]) => void;
}

export function HistoryGroupFilter({ theme, groupIds, onChange }: HistoryGroupFilterProps) {
	const sessions = useSessionStore((s) => s.sessions);
	const groups = useSessionStore((s) => s.groups);

	// Only groups that hold an agent: any other could only empty the list.
	const options = useMemo<FilterableSelectOption[]>(() => {
		const named = [...groups]
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name))
			.map((group) => ({
				value: group.id,
				label: group.emoji ? `${group.emoji} ${group.name}` : group.name,
			}));
		return [...named, { value: UNGROUPED_ID, label: UNGROUPED_NAME }].flatMap((option) => {
			const count = agentIdsInGroups([option.value], groups, sessions).length;
			return count > 0 ? [{ ...option, hint: String(count) }] : [];
		});
	}, [groups, sessions]);

	// A chosen group that was deleted or emptied has no pill to remove it by.
	useEffect(() => {
		const known = groupIds.filter((id) => options.some((option) => option.value === id));
		if (known.length !== groupIds.length) onChange(known);
	}, [groupIds, options, onChange]);

	const active = groupIds.length > 0;

	return (
		<>
			{groupIds.map((id) => {
				const label = options.find((option) => option.value === id)?.label;
				if (!label) return null;
				return (
					<span
						key={id}
						className="inline-flex items-center gap-1.5 pl-3 pr-1.5 py-1.5 rounded-full border text-xs max-w-[16rem]"
						style={{
							backgroundColor: theme.colors.accent + '20',
							borderColor: theme.colors.accent + '40',
							color: theme.colors.textMain,
						}}
						data-testid="history-group-pill"
					>
						<span className="truncate">{label}</span>
						<button
							type="button"
							onClick={() => onChange(groupIds.filter((other) => other !== id))}
							className="p-0.5 rounded-full hover:bg-white/10 transition-colors flex-shrink-0"
							title={`Remove ${label}`}
							aria-label={`Remove ${label}`}
						>
							<X className="w-3 h-3" style={{ color: theme.colors.textDim }} />
						</button>
					</span>
				);
			})}
			<FilterableMultiSelect
				theme={theme}
				options={options}
				values={groupIds}
				onChange={onChange}
				ariaLabel="Filter by group"
				title="Show only the agents in these groups"
				filterPlaceholder="Filter groups..."
				align="end"
				layerPriority={MODAL_PRIORITIES.DIRECTOR_NOTES_GROUP_FILTER}
				className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs flex-shrink-0 transition-colors hover:bg-white/10"
				style={{
					borderColor: active ? theme.colors.accent + '40' : theme.colors.border,
					color: active ? theme.colors.accent : theme.colors.textDim,
				}}
				testId="history-group-filter"
			>
				<FolderTree className="w-3.5 h-3.5" />
				Groups
				<ChevronDown className="w-3 h-3" />
			</FilterableMultiSelect>
		</>
	);
}
