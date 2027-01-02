/**
 * Per-agent voice indicators for the Left Bar.
 *
 * Four separate facts, four separate glyphs, all next to the agent's name:
 *
 *   - **Holding the floor.** This agent is what the live voice session is bound
 *     to, so anything said next lands here. A filled microphone.
 *   - **Thinking about your request.** A spoken request went to this agent and
 *     its answer is still being waited on. It stays here when the floor moves to
 *     another agent, which is when nothing else says who the wait is on.
 *   - **Being spoken.** This agent's reply is coming out of the speakers right
 *     now, which is not the same thing - a Conductor session speaks replies from
 *     whichever agent it routed to, and that agent may not hold the floor at all.
 *   - **Has a wake phrase.** Saying the phrase jumps straight into this agent.
 *     Without a badge that mapping is invisible, and an invisible mapping is one
 *     nobody uses.
 *
 * These COMPOSE with the status dot rather than replacing it. Green/yellow/red
 * still means ready/busy/error; the voice glyphs sit beside them and say
 * something the status colour cannot. Overloading the dot would mean losing the
 * agent's state for as long as it was being talked to, which is exactly when the
 * user most wants to know whether it is working.
 *
 * The component reads the stores itself instead of taking props, for the same
 * reason `VoiceIndicator` does: SessionItem is memoized on primitive props and
 * renders once per row, and threading four voice fields through SessionList
 * would re-render every row in the Left Bar on every voice event.
 */

import { memo } from 'react';
import { Volume2, Waves } from 'lucide-react';
import type { Theme } from '../../types';
import { readableTextOn } from '../../../shared/colorContrast';
import { usePrefersReducedMotion } from '../../hooks/utils/usePrefersReducedMotion';
import { selectACappellaEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useVoiceSessionStore } from '../../stores/voiceSessionStore';
import { selectWakePhraseFor, useVoiceUiStore } from '../../stores/voiceUiStore';
import { isVoiceSessionActive } from '../../../shared/acappella/session-state';
import { voiceScopeAgentId } from '../../../shared/acappella/document-scope';
import { voiceWorkingAgent } from '../../../shared/acappella/hud-state';
import { Spinner } from '../ui/Spinner';
import { VoiceFloorMark } from '../ACappella/VoiceFloorMark';

export interface AgentVoiceIndicatorProps {
	/** The agent this row is for. */
	sessionId: string;
	theme: Theme;
}

export const AgentVoiceIndicator = memo(function AgentVoiceIndicator({
	sessionId,
	theme,
}: AgentVoiceIndicatorProps) {
	const enabled = useSettingsStore(selectACappellaEnabled);
	const state = useVoiceSessionStore((s) => s.state);
	const scope = useVoiceSessionStore((s) => s.scope);
	const lastDispatch = useVoiceSessionStore((s) => s.lastDispatch);
	const thinking = useVoiceSessionStore((s) => voiceWorkingAgent(s)?.agentSessionId === sessionId);
	const wakePhrase = useVoiceUiStore(selectWakePhraseFor(sessionId));
	const reducedMotion = usePrefersReducedMotion();

	if (!enabled) return null;

	// A document conversation is bound to this agent too, so it lights the same
	// indicator: the row is answering "is the microphone pointed at me", and the
	// subject of the conversation does not change that answer.
	const hasFloor = isVoiceSessionActive(state) && voiceScopeAgentId(scope) === sessionId;
	const speaking = !thinking && state === 'speaking' && lastDispatch?.agentSessionId === sessionId;

	if (!hasFloor && !thinking && !speaking && !wakePhrase) return null;

	// The accent is the theme's own colour and the Left Bar row background is
	// too, so a theme whose accent sits near its sidebar would otherwise paint
	// these glyphs invisibly.
	const accent = readableTextOn(theme.colors.accent, [theme.colors.bgSidebar, theme.colors.bgMain]);

	return (
		<>
			{hasFloor && (
				<VoiceFloorMark
					theme={theme}
					testId="agent-voice-floor"
					label="Holding the voice floor: what you say next goes here"
				/>
			)}
			{thinking && (
				<span className="shrink-0 flex items-center" title="Thinking about your voice request">
					<Spinner
						size={12}
						color={accent}
						ariaLabel="Thinking about your voice request"
						testId="agent-voice-thinking"
					/>
				</span>
			)}
			{speaking && (
				<span
					data-testid="agent-voice-speaking"
					data-motion={reducedMotion ? 'static' : 'animated'}
					className={`shrink-0 flex items-center${reducedMotion ? '' : ' animate-pulse'}`}
					title="Speaking this agent's reply"
					aria-label="Speaking this agent's reply"
				>
					<Volume2 className="w-3 h-3" style={{ color: accent }} />
				</span>
			)}
			{wakePhrase && (
				<span
					data-testid="agent-voice-wake-phrase"
					className="shrink-0 flex items-center"
					title={`Wake phrase: "${wakePhrase}"`}
					aria-label={`Wake phrase: ${wakePhrase}`}
				>
					<Waves className="w-3 h-3" style={{ color: theme.colors.textDim }} />
				</span>
			)}
		</>
	);
});

export default AgentVoiceIndicator;
