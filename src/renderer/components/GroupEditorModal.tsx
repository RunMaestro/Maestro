import React, { useRef } from 'react';
import type { Theme } from '../types';
import { Modal, ModalFooter } from './ui/Modal';
import { FormInput } from './ui/FormInput';
import { GroupAppearancePicker } from './ui/EmojiPickerField';
import { usePluginContributions } from '../hooks/usePluginContributions';
import { selectGroupsPlusEnabled, useSettingsStore } from '../stores/settingsStore';

export interface GroupEditorModalProps {
	theme: Theme;
	title: string;
	priority: number;
	confirmLabel: string;
	groupName: string;
	onGroupNameChange: (name: string) => void;
	groupEmoji: string;
	onGroupEmojiChange: (emoji: string) => void;
	groupIcon?: string;
	onGroupIconChange: (icon: string | undefined) => void;
	groupColor?: string;
	onGroupColorChange: (color: string | undefined) => void;
	onConfirm: () => void;
	onClose: () => void;
	groupsPlusEnabled?: boolean;
	children?: React.ReactNode;
}

export function GroupEditorModal({
	theme,
	title,
	priority,
	confirmLabel,
	groupName,
	onGroupNameChange,
	groupEmoji,
	onGroupEmojiChange,
	groupIcon,
	onGroupIconChange,
	groupColor,
	onGroupColorChange,
	onConfirm,
	onClose,
	groupsPlusEnabled,
	children,
}: GroupEditorModalProps) {
	const inputRef = useRef<HTMLInputElement>(null);
	const storeGroupsPlusEnabled = useSettingsStore(selectGroupsPlusEnabled);
	const resolvedGroupsPlusEnabled = groupsPlusEnabled ?? storeGroupsPlusEnabled;
	const pluginContributions = usePluginContributions();
	const canSubmit = Boolean(groupName.trim());

	return (
		<Modal
			theme={theme}
			title={title}
			priority={priority}
			onClose={onClose}
			initialFocusRef={inputRef}
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={onConfirm}
					confirmLabel={confirmLabel}
					confirmDisabled={!canSubmit}
				/>
			}
		>
			<div className="space-y-4">
				<GroupAppearancePicker
					theme={theme}
					emoji={groupEmoji}
					icon={groupIcon}
					color={groupColor}
					onEmojiChange={onGroupEmojiChange}
					onIconChange={onGroupIconChange}
					onColorChange={onGroupColorChange}
					iconPacks={pluginContributions.iconPacks}
					restoreFocusRef={inputRef}
					groupsPlusEnabled={resolvedGroupsPlusEnabled}
				/>
				<FormInput
					ref={inputRef}
					theme={theme}
					label="Group Name"
					value={groupName}
					onChange={onGroupNameChange}
					onSubmit={canSubmit ? onConfirm : undefined}
					placeholder="Enter group name..."
					heightClass="h-[52px]"
					autoFocus
				/>
				{children}
			</div>
		</Modal>
	);
}
