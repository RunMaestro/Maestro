/**
 * ProfilingStartModal - the choices a performance capture starts with.
 *
 * "Debug: Start Performance Profiling" opens this instead of starting at once:
 *
 * - Stop after: a time cap (30s, 1m, 2m, 5m) or "Buffer full". The cap is
 *   enforced in the main process and ends the capture through the same
 *   auto-stop path the buffer watchdog uses, so the watchdog can still end it
 *   sooner.
 * - Send the result to an agent: once the bundle is saved (however the capture
 *   ends) the main process opens a new background tab on that agent with an
 *   analysis prompt naming the file.
 *
 * The last choices are remembered (`profilingStartChoice`). A click-driven
 * dialog, so `select-none`; Enter starts, Escape cancels.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import { Gauge } from 'lucide-react';
import type { Theme } from '../types';
import { Modal, ModalFooter } from './ui/Modal';
import { SegmentedControl } from './ui/SegmentedControl';
import { FilterableSelect, type FilterableSelectOption } from './ui/FilterableSelect';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { startProfilingRecording } from '../services/profilingCapture';
import { isSessionRemote } from '../utils/sessionHelpers';
import { isImeComposing } from '../utils/ime';
import { compareNamesIgnoringEmojis } from '../../shared/emojiUtils';
import {
	PROFILING_MAX_DURATION_IDS,
	PROFILING_MAX_DURATION_LABELS,
	profilingMaxDurationMs,
	resolveProfilingStartDefaults,
	type ProfilingMaxDurationId,
} from '../../shared/profilingOptions';

interface ProfilingStartModalProps {
	theme: Theme;
	onClose: () => void;
}

const DURATION_OPTIONS = PROFILING_MAX_DURATION_IDS.map((id) => ({
	value: id,
	label: PROFILING_MAX_DURATION_LABELS[id],
}));

export function ProfilingStartModal({ theme, onClose }: ProfilingStartModalProps) {
	const sessions = useSessionStore((s) => s.sessions);
	const lastChoice = useSettingsStore((s) => s.profilingStartChoice);
	const setProfilingStartChoice = useSettingsStore((s) => s.setProfilingStartChoice);

	// Agents that can take an AI tab. A remote agent is listed, but its hint says
	// the bundle is on this Mac: the prompt names a local path.
	const agents = useMemo(
		() =>
			sessions
				.filter((s) => s.toolType !== 'terminal')
				.slice()
				.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name)),
		[sessions]
	);
	const agentOptions = useMemo<FilterableSelectOption[]>(
		() =>
			agents.map((a) => ({
				value: a.id,
				label: a.name,
				hint: isSessionRemote(a) ? 'file is on this Mac' : undefined,
			})),
		[agents]
	);

	// Read once on open: later store changes must not move the user's picks.
	const [defaults] = useState(() => resolveProfilingStartDefaults(agents, lastChoice));
	const [maxDuration, setMaxDuration] = useState<ProfilingMaxDurationId>(defaults.maxDuration);
	const [sendTo, setSendTo] = useState(defaults.sendTo);
	const [agentId, setAgentId] = useState<string | null>(defaults.agentId);
	const [starting, setStarting] = useState(false);
	const startButtonRef = useRef<HTMLButtonElement>(null);

	const target = agents.find((a) => a.id === agentId) ?? null;
	const canStart = !starting && (!sendTo || target !== null);

	const handleStart = useCallback(async () => {
		if (!canStart) return;
		setStarting(true);
		setProfilingStartChoice({ maxDuration, sendTo, agentId });
		const started = await startProfilingRecording({
			maxDurationMs: profilingMaxDurationMs(maxDuration),
			sendTo: sendTo && target ? { agentId: target.id, agentName: target.name } : null,
		});
		if (started) onClose();
		else setStarting(false);
	}, [canStart, setProfilingStartChoice, maxDuration, sendTo, agentId, target, onClose]);

	// Enter starts from anywhere in the dialog except a button, which Enter
	// already clicks. The agent menu stops its own Enter, so a pick never starts.
	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (e.key !== 'Enter' || e.defaultPrevented || isImeComposing(e)) return;
			if (e.target instanceof HTMLButtonElement) return;
			e.preventDefault();
			void handleStart();
		},
		[handleStart]
	);

	return (
		<Modal
			theme={theme}
			title="Start Performance Profiling"
			priority={MODAL_PRIORITIES.DEBUG_PROFILING_START}
			onClose={onClose}
			headerIcon={<Gauge size={18} style={{ color: theme.colors.accent }} />}
			width={480}
			initialFocusRef={startButtonRef}
			testId="profiling-start-modal"
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={() => void handleStart()}
					confirmLabel="Start"
					confirmDisabled={!canStart}
					confirmButtonRef={startButtonRef}
				/>
			}
		>
			<div className="flex flex-col gap-5 select-none" onKeyDown={handleKeyDown}>
				<div className="flex flex-col gap-2">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Stop after
					</div>
					<SegmentedControl
						value={maxDuration}
						onChange={setMaxDuration}
						options={DURATION_OPTIONS}
						theme={theme}
						ariaLabel="Stop after"
						testId="profiling-start-duration"
					/>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						The capture still ends early if the trace buffer fills first, so no events are lost.
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<label
						className="flex items-center gap-2 text-sm cursor-pointer"
						style={{ color: theme.colors.textMain }}
					>
						<input
							type="checkbox"
							checked={sendTo}
							onChange={(e) => setSendTo(e.target.checked)}
							style={{ accentColor: theme.colors.accent }}
							data-testid="profiling-start-send"
						/>
						Send the result to an agent for analysis
					</label>
					<div className="pl-6 flex flex-col gap-1">
						<FilterableSelect
							theme={theme}
							options={agentOptions}
							value={agentId}
							onChange={(next) => {
								setAgentId(next);
								setSendTo(true);
							}}
							prefix="Agent"
							emptyLabel="Choose an agent"
							filterPlaceholder="Filter agents..."
							ariaLabel="Agent that analyzes the profile"
							disabled={agentOptions.length === 0}
							focusOnClose={() => startButtonRef.current?.focus()}
							layerPriority={MODAL_PRIORITIES.DEBUG_PROFILING_START_AGENT_MENU}
							testId="profiling-start-agent"
						/>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							{agentOptions.length === 0
								? 'No agents to send it to.'
								: 'Opens a new tab on that agent once the profile is saved.'}
						</div>
					</div>
				</div>
			</div>
		</Modal>
	);
}
