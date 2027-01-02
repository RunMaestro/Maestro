/**
 * CrewSquadDraftPicker - Zero-footprint `crewEnabled`-gated shell for the Pre-Flight
 * Crew Squad Draft Picker across Composer, Phone ComposerOptionsSheet,
 * PromptComposerModal, and BatchRunnerModal.
 *
 * When `encoreFeatures.crew` is off (and `forceEnabled` is not set), this component
 * returns `null` immediately with zero `useCrewStore` subscriptions and zero Crew
 * popover/catalog code loaded. The interactive body (`CrewSquadDraftPopover`) is
 * code-split via `React.lazy` and loaded only when Crew is enabled.
 */

import { lazy, Suspense } from 'react';
import type { Theme } from '../../types';
import type { CrewSquadDraft } from '../../../shared/crew/types';
import { useSettingsStore } from '../../stores/settingsStore';

export type CrewSquadDraftSurface = 'toolbar' | 'prompt-modal' | 'phone-sheet' | 'batch-section';

const CREW_DRAFT_BLOCK_RE =
	/^\[CREW-DRAFT\s+[^\]]+\](?:\r?\n(?:Use installed Crew persona skills|Analyze the request and use Crew)[^\r\n]*)?\r?\n*/;

/** Remove any leading host-templated `[CREW-DRAFT]` block from a prompt string. */
export function stripCrewDraftPreamble(text: string): string {
	return text.replace(CREW_DRAFT_BLOCK_RE, '');
}

/** Prepend or replace the visible `[CREW-DRAFT]` block at the top of a prompt string. */
export function applyCrewDraftPreamble(currentText: string, preamble: string): string {
	const cleaned = stripCrewDraftPreamble(currentText);
	const trimmedPreamble = preamble.trim();
	if (!trimmedPreamble) return cleaned;
	return cleaned.length > 0 ? `${trimmedPreamble}\n\n${cleaned}` : `${trimmedPreamble}\n`;
}

/**
 * Prepend a host-generated `[CREW-DRAFT]` directive for hidden attachment without stripping
 * user-authored text that happens to mention `[CREW-DRAFT ...]`.
 */
export function prependCrewDraftPreamble(currentText: string, preamble: string): string {
	const trimmedPreamble = preamble.trim();
	if (!trimmedPreamble) return currentText;
	return currentText.length > 0 ? `${trimmedPreamble}\n\n${currentText}` : `${trimmedPreamble}\n`;
}

export interface CrewSquadDraftPickerProps {
	theme: Theme;
	surface: CrewSquadDraftSurface;
	/** Optional callback invoked when the user applies a visible `[CREW-DRAFT]` preamble. */
	onApplyPreamble?: (preamble: string, draft: CrewSquadDraft) => void;
	/** Optional callback invoked when the user clears the active draft preamble. */
	onClearPreamble?: () => void;
	/**
	 * When true, keep the selected draft local to this picker instead of reading or mutating
	 * the shared interactive composer `activeDraft` in `useCrewStore`.
	 */
	isolated?: boolean;
	/** Optional controlled draft when `isolated` is true. */
	draft?: CrewSquadDraft | null;
	/** Optional callback invoked whenever the selected draft changes or is cleared (`null`). */
	onDraftChange?: (draft: CrewSquadDraft | null) => void;
	/**
	 * Explicit workspace hash for the session or worktree that will receive this draft.
	 * Overrides `useCrewStore.workspaceHash` and prevents cross-workspace draft leakage.
	 */
	workspaceHash?: string | null;
	/**
	 * Optional workspace path used to resolve the target `workspaceHash` on demand if
	 * `workspaceHash` has not finished hashing yet when the user picks a squad.
	 */
	workspacePath?: string | null;
	/** Whether the target workspace belongs to an SSH remote session (lexical hash only). */
	isRemote?: boolean;
	/**
	 * Agent and working-directory key for a shared composer, or a target key for an
	 * isolated picker. A scope change invalidates pending requests.
	 */
	workspaceScopeKey?: string;
	/**
	 * Optional callback invoked whenever a squad draft request is pending (`true`) or settles,
	 * falls back, or is cleared (`false`).
	 */
	onPendingChange?: (pending: boolean) => void;
	/** Optional override for test environments. */
	forceEnabled?: boolean;
}

const LazyCrewSquadDraftPopover = lazy(() =>
	import('./CrewSquadDraftPopover').then((m) => ({
		default: m.CrewSquadDraftPopover,
	}))
);

export function CrewSquadDraftPicker(props: CrewSquadDraftPickerProps) {
	const encoreCrewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const enabled = props.forceEnabled ?? encoreCrewEnabled;

	if (!enabled) return null;

	return (
		<Suspense fallback={null}>
			<LazyCrewSquadDraftPopover {...props} />
		</Suspense>
	);
}
