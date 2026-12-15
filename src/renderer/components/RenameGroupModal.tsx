import React from 'react';
import type { Theme, Group } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { GroupEditorModal } from './GroupEditorModal';

interface RenameGroupModalProps {
	theme: Theme;
	groupId: string;
	groupName: string;
	setGroupName: (name: string) => void;
	groupEmoji: string;
	setGroupEmoji: (emoji: string) => void;
	groupIcon?: string;
	setGroupIcon: (icon: string | undefined) => void;
	groupColor?: string;
	setGroupColor: (color: string | undefined) => void;
	onClose: () => void;
	groups: Group[];
	setGroups: React.Dispatch<React.SetStateAction<Group[]>>;
}

export function RenameGroupModal(props: RenameGroupModalProps) {
	const {
		theme,
		groupId,
		groupName,
		setGroupName,
		groupEmoji,
		setGroupEmoji,
		groupIcon,
		setGroupIcon,
		groupColor,
		setGroupColor,
		onClose,
		groups: _groups,
		setGroups,
	} = props;

	const handleRename = () => {
		if (!groupName.trim() || !groupId) return;
		setGroups((prev) =>
			prev.map((g) =>
				g.id === groupId
					? {
							...g,
							name: groupName.trim().toUpperCase(),
							emoji: groupEmoji,
							icon: groupIcon,
							color: groupColor,
						}
					: g
			)
		);
		onClose();
	};

	return (
		<GroupEditorModal
			theme={theme}
			title="Rename Group"
			priority={MODAL_PRIORITIES.RENAME_GROUP}
			confirmLabel="Rename"
			groupName={groupName}
			onGroupNameChange={setGroupName}
			groupEmoji={groupEmoji}
			onGroupEmojiChange={setGroupEmoji}
			groupIcon={groupIcon}
			onGroupIconChange={setGroupIcon}
			groupColor={groupColor}
			onGroupColorChange={setGroupColor}
			onConfirm={handleRename}
			onClose={onClose}
		/>
	);
}
