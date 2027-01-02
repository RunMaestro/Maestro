/**
 * UI Components - Reusable UI primitives
 *
 * This directory contains shared UI components that encapsulate common
 * patterns used throughout the application.
 */

export { Modal, ModalFooter, ModalSubtitle } from './Modal';
export type { ModalProps, ModalFooterProps } from './Modal';

export { FormInput } from './FormInput';
export type { FormInputProps } from './FormInput';
export { FormFieldLabel } from './FormFieldLabel';
export type { FormFieldLabelProps } from './FormFieldLabel';

export { FilterInput } from './FilterInput';
export type { FilterInputProps } from './FilterInput';

export { EmojiPickerField, EmojiPickerOverlay, GroupAppearancePicker } from './EmojiPickerField';
export type {
	EmojiPickerFieldProps,
	EmojiPickerOverlayProps,
	GroupAppearancePickerProps,
} from './EmojiPickerField';

export { Checkbox, CheckboxMark } from './Checkbox';
export type { CheckboxProps, CheckboxMarkProps, CheckboxSize } from './Checkbox';
export { ToggleSwitch, ToggleSwitchTrack } from './ToggleSwitch';
export type { ToggleSwitchProps, ToggleSwitchTrackProps, ToggleSwitchSize } from './ToggleSwitch';

export { ProviderAvailabilityBar, PROVIDER_BAR_NAV_EXEMPT_ATTR } from './ProviderAvailabilityBar';
export type { ProviderAvailabilityBarProps } from './ProviderAvailabilityBar';

export { CollapsedCommandsNotice } from './CollapsedCommandsNotice';
export type { CollapsedCommandsNoticeProps } from './CollapsedCommandsNotice';

export { RadioGroup } from './RadioGroup';
export type { RadioGroupProps, RadioOption } from './RadioGroup';
export { SegmentedControl } from './SegmentedControl';
export type { SegmentedControlProps, SegmentedOption } from './SegmentedControl';

export { SortableTh } from './SortableTh';
export type { SortableThProps } from './SortableTh';

export { Spinner } from './Spinner';
export type { SpinnerProps } from './Spinner';

export { Pager } from './Pager';
export type { PagerProps } from './Pager';

export { Disclosure } from './Disclosure';
export type { DisclosureProps } from './Disclosure';
export { HeaderActionButton } from './HeaderActionButton';
export type { HeaderActionButtonProps } from './HeaderActionButton';
export { DataSummaryStrip, DataSummaryCount, DataSummaryFacts } from './DataSummaryStrip';
export type { DataSummaryFact } from './DataSummaryStrip';

export { GhostIconButton } from './GhostIconButton';
export type { GhostIconButtonProps } from './GhostIconButton';

export { EmptyStatePlaceholder } from './EmptyStatePlaceholder';
export type { EmptyStatePlaceholderProps } from './EmptyStatePlaceholder';

export { ModalTabStrip, tabPanelProps, useModalTabs, useModalTabCycling } from './ModalTabStrip';
export type {
	ModalTab,
	ModalTabStripProps,
	UseModalTabsOptions,
	UseModalTabCyclingOptions,
} from './ModalTabStrip';

export { ShortcutFilterButton } from './ShortcutFilterButton';
export type { ShortcutFilterButtonProps } from './ShortcutFilterButton';

export { WorktreePill } from './WorktreePill';
export { GroupPill } from './GroupPill';
export type { GroupPillProps } from './GroupPill';

export { TurnSettingPills } from './TurnSettingPills';
export type { TurnSettingPillsProps } from './TurnSettingPills';

export { FITTING_PILL_GRID, FittingPillRow } from './FittingPillRow';

export { HoverTooltip } from './HoverTooltip';
export type { HoverTooltipProps } from './HoverTooltip';

export { ResizeHandles } from './ResizeHandles';

export { CalendarPicker } from './CalendarPicker';
export type { CalendarPickerProps } from './CalendarPicker';

export { EscCloseButton } from './EscCloseButton';
export type { EscCloseButtonProps } from './EscCloseButton';

export { Keycap, KeycapHint } from './Keycap';
export type { KeycapProps, KeycapHintProps, KeycapTone } from './Keycap';

export { CopyIconButton } from './CopyIconButton';
export type { CopyIconButtonProps } from './CopyIconButton';

export { RemoveBadgeButton } from './RemoveBadgeButton';
export type { RemoveBadgeButtonProps } from './RemoveBadgeButton';

export { FontScaleControl } from './FontScaleControl';
export type { FontScaleControlProps } from './FontScaleControl';
export { ScaleControl } from './ScaleControl';
export type { ScaleControlProps } from './ScaleControl';

export { CornerCountBadge } from './CornerCountBadge';
export type { CornerCountBadgeProps } from './CornerCountBadge';

export { GitChangeCounts } from './GitChangeCounts';
export type { GitChangeCountsProps } from './GitChangeCounts';

export { GitRunningBadge } from './GitRunningBadge';
export type { GitRunningBadgeProps } from './GitRunningBadge';

export { TextareaLineNumbers, lineNumberGutterMetrics } from './TextareaLineNumbers';
export type { TextareaLineNumbersProps, LineNumberGutterMetrics } from './TextareaLineNumbers';

export { CornerDot } from './CornerDot';
export type { CornerDotProps } from './CornerDot';

export { CountBadge } from './CountBadge';
export type { CountBadgeProps } from './CountBadge';

export { MiniBadge } from './MiniBadge';
export type { MiniBadgeProps } from './MiniBadge';

export { StartTruncatedText } from './StartTruncatedText';
export type { StartTruncatedTextProps } from './StartTruncatedText';

export { ShortcutHint, shortcutSuffix } from './ShortcutHint';
export type { ShortcutHintProps } from './ShortcutHint';

export { CelebrationOverlay, CELEBRATION_CONFETTI_COLORS } from './CelebrationOverlay';
export type {
	CelebrationOverlayProps,
	CelebrationOverlayRenderProps,
	ConfettiLauncher,
} from './CelebrationOverlay';

export { CatalogBrowserModal } from './CatalogBrowserModal';
export type { CatalogBrowserModalProps } from './CatalogBrowserModal';

export {
	ContextMenu,
	ContextMenuItem,
	ContextMenuDivider,
	ContextMenuFlyout,
	useFlyoutSubmenu,
} from './ContextMenu';
export type {
	ContextMenuProps,
	ContextMenuItemProps,
	ContextMenuDividerProps,
	ContextMenuFlyoutProps,
} from './ContextMenu';

export { SearchPaletteModal } from './SearchPaletteModal';
export type { SearchPaletteModalProps } from './SearchPaletteModal';

export { HighlightSnippet } from './HighlightSnippet';
export type { HighlightSnippetProps } from './HighlightSnippet';

export { OnboardingStepFooter } from './OnboardingStepFooter';
export type { OnboardingStepFooterProps } from './OnboardingStepFooter';
