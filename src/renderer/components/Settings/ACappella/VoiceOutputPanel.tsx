/**
 * Voice and Speed - what the assistant sounds like, and how the HUD behaves.
 *
 * Everything here applies to the NEXT SPOKEN SENTENCE, not the next session.
 * That is the whole design constraint: a voice you have to restart a
 * conversation to audition is a voice nobody tunes, so the voice, the rate, and
 * the volume are read per sentence by the speech scheduler
 * (`getSpeechOptions`), and the volume is additionally pushed straight at the
 * live audio host.
 *
 * The audio-destination statement is repeated at the top on purpose. It also
 * appears in Voice Providers, and the duplication is deliberate rather than
 * sloppy: this is the panel someone opens to change a voice, and "which voice"
 * is exactly the choice that quietly moves audio off the machine when it swaps a
 * local engine for a hosted one. Computed from the live selection through
 * `summariseVoiceEgress`, never written as copy.
 */

import { ToggleSettingRow } from '../tabs/DisplayTab/components/ToggleSettingRow';
import { setVoiceListenMode } from '../../../services/voiceListening';
import {
	VOICE_LISTEN_MODE_LABELS,
	VOICE_LISTEN_MODES,
	type VoiceListenMode,
} from '../../../../shared/acappella/listen-mode';
import type { TtsVoice } from '../../../../shared/acappella/providers';
import type { SwitchableVoiceMode } from '../../../../shared/acappella/voice-mode';
import { useCallback, useEffect, useState } from 'react';
import { Play, RefreshCw, RotateCcw, Sliders, Subtitles } from 'lucide-react';

import {
	summariseVoiceEgress,
	OPENAI_REALTIME_PROVIDER_ID,
	VOICE_STUDIO_TTS_PROVIDER_ID,
} from '../../../../shared/acappella/provider-catalog';
import type { BackgroundAnnouncementSetting } from '../../../../shared/acappella/announcements';
import { VOICE_PREVIEW_LINE } from '../../../../shared/acappella/voice-control';
import {
	MAX_CAPTION_OPACITY,
	MIN_CAPTION_OPACITY,
	type VoiceCaptionFont,
	type VoiceCaptionPosition,
	type VoiceCaptionSize,
	type VoiceHudMinimizeBehavior,
} from '../../../../shared/acappella/ui-prefs';
import {
	MAX_IDLE_TIMEOUT_MS,
	MAX_TTS_RATE,
	MAX_TTS_VOLUME,
	MIN_IDLE_TIMEOUT_MS,
	MIN_TTS_RATE,
	MIN_TTS_VOLUME,
	TTS_RATE_STEP,
	TTS_VOLUME_STEP,
} from '../../../../shared/acappella/voice-controls';
import type { Theme } from '../../../types';
import { useVoiceUiStore } from '../../../stores/voiceUiStore';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { ThemedSelect } from '../../shared/ThemedSelect';
import { ToggleButtonGroup } from '../../ToggleButtonGroup';
import { SettingsSectionHeading } from '../SettingsSectionHeading';
import { SectionCard } from '../tabs/DisplayTab/components/SectionCard';
import { CardButton } from '../tabs/LocalModelsTab/CardButton';
import { useVoiceControls } from './useVoiceControls';
import { useVoiceProviderSelection } from './useVoiceProviderSelection';

export interface VoiceOutputPanelProps {
	theme: Theme;
	/** Mirror of the A Cappella Encore flag. */
	enabled: boolean;
	selectionVersion?: number;
}

// The line a Preview speaks lives in shared, because `maestro-cli voice
// preview` speaks the same one. Re-exported for the callers that import it here.
export { VOICE_PREVIEW_LINE };

const ANNOUNCEMENT_OPTIONS: Array<{ value: BackgroundAnnouncementSetting; label: string }> = [
	{ value: 'auto', label: 'Auto' },
	{ value: 'on', label: 'Always' },
	{ value: 'off', label: 'Never' },
];

const MINIMIZE_OPTIONS: Array<{ value: VoiceHudMinimizeBehavior; label: string }> = [
	{ value: 'manual', label: 'Only when I ask' },
	{ value: 'auto-idle', label: 'When the turn ends' },
];

const CAPTION_POSITION_OPTIONS: Array<{ value: VoiceCaptionPosition; label: string }> = [
	{ value: 'top', label: 'Top' },
	{ value: 'center', label: 'Center' },
	{ value: 'bottom', label: 'Bottom' },
];

const CAPTION_SIZE_OPTIONS: Array<{ value: VoiceCaptionSize; label: string }> = [
	{ value: 'small', label: 'Small' },
	{ value: 'medium', label: 'Medium' },
	{ value: 'large', label: 'Large' },
	{ value: 'huge', label: 'Huge' },
];

const CAPTION_FONT_OPTIONS: Array<{ value: VoiceCaptionFont; label: string }> = [
	{ value: 'interface', label: 'Interface' },
	{ value: 'serif', label: 'Serif' },
	{ value: 'mono', label: 'Mono' },
];

const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });
const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
const GENDER_LABELS: Record<string, string> = {
	female: 'Female',
	male: 'Male',
	neutral: 'Neutral',
	unknown: 'Unknown',
};

export function VoiceOutputPanel({ theme, enabled, selectionVersion }: VoiceOutputPanelProps) {
	const selection = useVoiceProviderSelection(enabled, selectionVersion);
	const controls = useVoiceControls(enabled);
	const ui = useVoiceUiStore();

	const [voices, setVoices] = useState<TtsVoice[]>([]);
	const [filters, setFilters] = useState({ gender: 'all', language: 'all', region: 'all' });
	const [previewNote, setPreviewNote] = useState<string | null>(null);
	const [voiceRefresh, setVoiceRefresh] = useState(0);
	const [voicesLoading, setVoicesLoading] = useState(false);
	const [voiceListError, setVoiceListError] = useState<string | null>(null);

	const ttsProviderId =
		selection.pipeline === 'realtime' ? OPENAI_REALTIME_PROVIDER_ID : selection.providerIds.tts;

	useEffect(() => {
		setFilters({ gender: 'all', language: 'all', region: 'all' });
	}, [ttsProviderId]);

	// Read through `getState()` rather than the subscribed `ui` object: `load` is
	// stable on the store, but depending on `ui` would re-read settings from disk
	// on every state change the panel makes.
	useEffect(() => {
		void useVoiceUiStore.getState().load();
	}, []);

	useEffect(() => {
		let cancelled = false;
		setVoices([]);
		setVoiceListError(null);
		void (async () => {
			// Listing voices is an authenticated request for a hosted provider, so it
			// is not made until the feature is on: drawing a settings panel must not
			// spend an API call.
			if (!enabled) return;
			setVoicesLoading(true);
			try {
				const listed = await window.maestro.voice.listVoices();
				if (!cancelled) setVoices(listed);
			} catch {
				if (!cancelled)
					setVoiceListError('Could not load voices. Check the provider connection and try again.');
			} finally {
				if (!cancelled) setVoicesLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [enabled, ttsProviderId, voiceRefresh]);

	const preview = useCallback(async (voiceId?: string) => {
		setPreviewNote('Speaking...');
		const spoke = await window.maestro.voice
			.previewVoice(VOICE_PREVIEW_LINE, voiceId)
			.catch((error: Error) => {
				setPreviewNote(error.message);
				return null;
			});
		if (spoke === null) return;
		setPreviewNote(spoke ? null : 'That voice could not be previewed.');
	}, []);

	const egress = summariseVoiceEgress([ttsProviderId]);
	const voiceOptions = voices.map((voice) => {
		let language = 'unknown';
		let region = 'unknown';
		if (voice.language) {
			try {
				const locale = new Intl.Locale(voice.language.replace(/_/g, '-'));
				language = locale.language;
				region = locale.region ?? 'unknown';
			} catch {
				// A provider's free-text language is not necessarily a locale tag.
			}
		}
		return { ...voice, gender: voice.gender ?? 'unknown', language, region };
	});
	const filterGroups = [
		{ key: 'gender' as const, label: 'Gender', name: (value: string) => GENDER_LABELS[value] },
		{
			key: 'language' as const,
			label: 'Language',
			name: (value: string) => LANGUAGE_NAMES.of(value) ?? value,
		},
		{
			key: 'region' as const,
			label: 'Region',
			name: (value: string) => REGION_NAMES.of(value) ?? value,
		},
	].map((group) => ({
		...group,
		options: [
			{ value: 'all', label: 'All' },
			...Array.from(new Set(voiceOptions.map((voice) => voice[group.key])))
				.map((value) => ({ value, label: value === 'unknown' ? 'Unknown' : group.name(value) }))
				.sort((a, b) => a.label.localeCompare(b.label)),
		],
	}));
	const filteredVoices = voiceOptions.filter((voice) =>
		filterGroups.every(
			(group) => filters[group.key] === 'all' || filters[group.key] === voice[group.key]
		)
	);
	const hasFilters = Object.values(filters).some((value) => value !== 'all');

	return (
		<div className="select-none space-y-5">
			<SettingsSectionHeading icon={Sliders}>Voice and Speed</SettingsSectionHeading>

			{/* Where the audio goes, computed from the TTS slot rather than written.
			    Repeated from Voice Providers because this is the panel where someone
			    swaps a local voice for a hosted one. */}
			<div
				data-setting-id="encore-a-cappella-voice-audio-destination"
				className="p-3 rounded border text-xs"
				style={{
					borderColor: egress.audioLeaves ? theme.colors.warning : theme.colors.success,
					backgroundColor: theme.colors.bgMain,
					color: theme.colors.textMain,
				}}
			>
				{egress.statement}
			</div>

			{/* -- Voice ------------------------------------------------------- */}
			<div data-setting-id="encore-a-cappella-voice-selection">
				<SectionCard theme={theme}>
					<div>
						<div className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
							Voice
						</div>
						<p className="text-xs opacity-70 mt-0.5 mb-2">
							Preview speaks one fixed line, so two voices can be compared on the same words. You
							can hear a voice before you pick it.
						</p>
					</div>

					{voices.length > 0 && (
						<div className="space-y-2">
							<div className="grid grid-flow-col auto-cols-fr gap-3">
								{filterGroups
									.filter((group) => group.options.length > 2)
									.map((group) => (
										<div key={group.key} className="min-w-0">
											<label
												htmlFor={`acappella-voice-filter-${group.key}`}
												className="block text-xs opacity-70 mb-1"
											>
												{group.label}
											</label>
											<ThemedSelect
												theme={theme}
												id={`acappella-voice-filter-${group.key}`}
												aria-label={`Filter voices by ${group.label.toLowerCase()}`}
												value={filters[group.key]}
												options={group.options}
												disabled={!enabled}
												filterable={group.key !== 'gender'}
												filterPlaceholder={`Search ${group.label.toLowerCase()}...`}
												onChange={(value) =>
													setFilters((current) => ({ ...current, [group.key]: value }))
												}
											/>
										</div>
									))}
							</div>
							<div className="flex flex-wrap items-center gap-3 text-xs">
								<span className="opacity-70" role="status">
									{filteredVoices.length} of {voices.length} voices
								</span>
								{hasFilters && (
									<button
										type="button"
										className="hover:underline focus:outline-none focus-visible:ring-2 rounded"
										style={{ color: theme.colors.accent }}
										onClick={() => setFilters({ gender: 'all', language: 'all', region: 'all' })}
									>
										Clear filters
									</button>
								)}
							</div>
							{hasFilters &&
								voices.some((voice) => voice.id === selection.voiceId) &&
								!filteredVoices.some((voice) => voice.id === selection.voiceId) && (
									<p className="text-xs opacity-70">
										Your current voice is hidden by these filters.
									</p>
								)}
						</div>
					)}

					{voices.length === 0 ? (
						<p className="text-xs opacity-70">
							{voiceListError ??
								(ttsProviderId === VOICE_STUDIO_TTS_PROVIDER_ID
									? 'No VoiceStudio profiles loaded. Check its source connection and refresh voices.'
									: 'This engine has one voice. Nothing to choose between.')}
						</p>
					) : filteredVoices.length === 0 ? (
						<p className="text-xs opacity-70">
							No voices match these filters. Clear filters to see all voices.
						</p>
					) : (
						<div
							className="max-h-52 overflow-y-auto scrollbar-thin rounded border"
							style={{ borderColor: theme.colors.border }}
							role="radiogroup"
							aria-label="Voice"
						>
							{filteredVoices.map((voice) => {
								const selected = selection.voiceId === voice.id;
								return (
									<div
										key={voice.id}
										className="flex items-center gap-2 px-2 py-1.5 border-b last:border-b-0"
										style={{ borderColor: theme.colors.border }}
									>
										<input
											type="radio"
											id={`acappella-voice-${encodeURIComponent(voice.id)}`}
											name="acappella-voice"
											checked={selected}
											disabled={!enabled}
											onChange={() => void selection.setVoiceId(voice.id)}
										/>
										<label
											htmlFor={`acappella-voice-${encodeURIComponent(voice.id)}`}
											className="flex-1 text-xs truncate cursor-pointer"
											style={{ color: theme.colors.textMain }}
										>
											{voice.name}
										</label>
										<button
											type="button"
											data-testid={`voice-preview-${voice.id}`}
											aria-label={`Preview ${voice.name}`}
											title={`Preview ${voice.name}`}
											disabled={!enabled}
											onClick={() => void preview(voice.id)}
											className="p-1 rounded border disabled:opacity-50 hover:opacity-80 focus:outline-none focus-visible:ring-2"
											style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
										>
											<Play className="w-3 h-3" />
										</button>
									</div>
								);
							})}
						</div>
					)}

					{(ttsProviderId === VOICE_STUDIO_TTS_PROVIDER_ID || voiceListError) && (
						<CardButton
							theme={theme}
							icon={RefreshCw}
							label="Refresh voices"
							onClick={() => setVoiceRefresh((value) => value + 1)}
							disabled={!enabled || voicesLoading}
							testId="voice-refresh-voices"
						/>
					)}
					<div className="flex items-center gap-2">
						<button
							type="button"
							data-testid="voice-preview-current"
							disabled={!enabled}
							onClick={() => void preview()}
							className="px-2 py-1 rounded border text-xs disabled:opacity-50 focus:outline-none focus-visible:ring-2"
							style={{ borderColor: theme.colors.accent, color: theme.colors.textMain }}
						>
							Preview current voice
						</button>
						{previewNote && <span className="text-xs opacity-70">{previewNote}</span>}
					</div>
				</SectionCard>
			</div>

			{/* -- Speed and volume -------------------------------------------- */}
			<div data-setting-id="encore-a-cappella-speed-volume">
				<SectionCard theme={theme}>
					<div>
						<div className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
							Speed and volume
						</div>
						<p className="text-xs opacity-70 mt-0.5 mb-2">
							Both take effect on the next sentence spoken, not the next session, so you can tune
							them mid-conversation.
						</p>
					</div>

					<div className="flex items-center gap-3">
						<label className="text-xs opacity-70 w-16" htmlFor="acappella-rate">
							Speed
						</label>
						<input
							id="acappella-rate"
							type="range"
							min={MIN_TTS_RATE}
							max={MAX_TTS_RATE}
							step={TTS_RATE_STEP}
							disabled={!enabled}
							value={selection.rate}
							onChange={(event) => void selection.setRate(Number(event.target.value))}
							className="flex-1"
						/>
						<span className="text-xs tabular-nums opacity-70 w-12 text-right">
							{selection.rate.toFixed(2)}x
						</span>
					</div>

					<div className="flex items-center gap-3">
						<label className="text-xs opacity-70 w-16" htmlFor="acappella-volume">
							Volume
						</label>
						<input
							id="acappella-volume"
							type="range"
							min={MIN_TTS_VOLUME}
							max={MAX_TTS_VOLUME}
							step={TTS_VOLUME_STEP}
							disabled={!enabled}
							value={selection.volume}
							onChange={(event) => void selection.setVolume(Number(event.target.value))}
							className="flex-1"
						/>
						<span className="text-xs tabular-nums opacity-70 w-12 text-right">
							{Math.round(selection.volume * 100)}%
						</span>
					</div>
					<p className="text-xs opacity-70">
						The slider stops short of silence on purpose. Muting is the HUD&apos;s speaker button,
						which shows that it is muted; a volume dragged to zero would not.
					</p>
				</SectionCard>
			</div>

			{/* -- Announcements ------------------------------------------------ */}
			<div data-setting-id="encore-a-cappella-background-announcements">
				<SectionCard theme={theme}>
					<div>
						<div className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
							Background completions
						</div>
						<p className="text-xs opacity-70 mt-0.5 mb-2">
							Whether an agent finishing outside the current turn is spoken about. Auto is on while
							you are talking to the Conductor and off inside one agent&apos;s session, because
							another agent talking over that conversation is an interruption you did not ask for.
						</p>
					</div>
					<ToggleButtonGroup
						theme={theme}
						value={selection.backgroundAnnouncements}
						options={ANNOUNCEMENT_OPTIONS}
						disabled={!enabled}
						onChange={(value) =>
							void selection.setBackgroundAnnouncements(value as BackgroundAnnouncementSetting)
						}
					/>
				</SectionCard>
			</div>

			{/* -- HUD ---------------------------------------------------------- */}
			<div data-setting-id="encore-a-cappella-hud">
				<SettingsSectionHeading icon={Sliders}>Voice session</SettingsSectionHeading>
				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Hold while busy"
						ariaLabel="Hold while busy"
						disabled={!enabled}
						description="Pause microphone input while the conversation is working, then resume automatically. Applies to Group Chat and agent conversations."
						checked={ui.holdWhileBusy}
						onChange={(value) => void ui.setHoldWhileBusy(value)}
						clickableRow
					/>
					<div>
						<div className="font-medium mb-1">Default voice mode</div>
						<p className="text-xs opacity-70 mb-2">
							Who a composer microphone talks to. Conductor is the Operator: it drives Maestro (go
							to an agent or tab, next unread, open a panel) and routes work to the right agent. Tab
							and Agent pin the session to one conversation. The Left Bar voice button always starts
							the Operator. Group Chat always talks to its moderator.
						</p>
						<ToggleButtonGroup
							theme={theme}
							value={ui.defaultMode}
							options={[
								{ value: 'tab', label: 'Tab' },
								{ value: 'agent', label: 'Agent' },
								{ value: 'conductor', label: 'Conductor' },
							]}
							disabled={!enabled}
							onChange={(value) => void ui.setDefaultMode(value as SwitchableVoiceMode)}
						/>
					</div>
					<div>
						<div className="font-medium mb-1">Listening mode</div>
						<p className="text-xs opacity-70 mb-2">
							Open mic keeps the microphone open and takes everything said. Wake word keeps it open
							too, but only takes speech that starts with the wake phrase, one request at a time.
							Push-to-talk opens it only while you hold the talk button. Say "wake word mode" or
							"open mic" to switch mid-session.
						</p>
						<ToggleButtonGroup
							theme={theme}
							value={ui.listenMode}
							options={VOICE_LISTEN_MODES.map((mode) => ({
								value: mode,
								label: VOICE_LISTEN_MODE_LABELS[mode],
							}))}
							disabled={!enabled}
							onChange={(value) => void setVoiceListenMode(value as VoiceListenMode)}
						/>
					</div>
					<div className="flex items-start justify-between gap-3">
						<div>
							<div className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
								Live transcript
							</div>
							<p className="text-xs opacity-70 mt-0.5">
								Show the scrollback inside the HUD, with a chip on each turn saying which agent and
								tab it was sent to. Also toggled from the HUD itself.
							</p>
						</div>
						<ToggleSwitch
							theme={theme}
							checked={ui.transcriptVisible}
							disabled={!enabled}
							ariaLabel="Live transcript"
							onChange={(checked) => void ui.setTranscriptVisible(checked)}
						/>
					</div>

					<div>
						<div className="text-xs opacity-70 mb-1">Minimize the HUD</div>
						<ToggleButtonGroup
							theme={theme}
							value={ui.minimizeBehavior}
							options={MINIMIZE_OPTIONS}
							disabled={!enabled}
							onChange={(value) => void ui.setMinimizeBehavior(value as VoiceHudMinimizeBehavior)}
						/>
						<p className="text-xs opacity-70 mt-1">
							Minimizing docks the HUD into the voice button at the foot of the Left Bar and leaves
							the session running. Sessions start docked. Closing the HUD ends the session.
						</p>
					</div>

					<div className="flex items-center gap-2">
						<button
							type="button"
							data-testid="voice-hud-reset-position"
							onClick={() => void ui.setHudPosition(null)}
							className="flex items-center gap-1.5 px-2 py-1 rounded border text-xs hover:opacity-80 focus:outline-none focus-visible:ring-2"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						>
							<RotateCcw className="w-3 h-3" />
							Reset HUD position
						</button>
						<span className="text-xs opacity-70">
							{ui.hudPosition
								? `Currently at ${Math.round(ui.hudPosition.left)}, ${Math.round(ui.hudPosition.top)}.`
								: 'Currently at the default, bottom right.'}
						</span>
					</div>
				</SectionCard>
			</div>

			{/* -- Captions ----------------------------------------------------- */}
			<div data-setting-id="encore-a-cappella-captions">
				<SettingsSectionHeading icon={Subtitles}>Captions</SettingsSectionHeading>
				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Live captions"
						ariaLabel="Live captions"
						disabled={!enabled}
						description="Float what A Cappella says back over the app in large type. Clicks pass straight through them."
						checked={ui.captionsEnabled}
						onChange={(value) => void ui.setCaptionPrefs({ captionsEnabled: value })}
						clickableRow
					/>
					<ToggleSettingRow
						theme={theme}
						title="Show what I say"
						ariaLabel="Show what I say"
						disabled={!enabled || !ui.captionsEnabled}
						description="Caption your own words as they are heard, too. Off: the moving ring around the microphone is the only sign you are being heard."
						checked={ui.captionsShowYou}
						onChange={(value) => void ui.setCaptionPrefs({ captionsShowYou: value })}
						clickableRow
					/>
					<div>
						<div className="text-xs opacity-70 mb-1">Position</div>
						<ToggleButtonGroup
							theme={theme}
							value={ui.captionsPosition}
							options={CAPTION_POSITION_OPTIONS}
							disabled={!enabled || !ui.captionsEnabled}
							onChange={(value) =>
								void ui.setCaptionPrefs({ captionsPosition: value as VoiceCaptionPosition })
							}
						/>
					</div>
					<div>
						<div className="text-xs opacity-70 mb-1">Size</div>
						<ToggleButtonGroup
							theme={theme}
							value={ui.captionsSize}
							options={CAPTION_SIZE_OPTIONS}
							disabled={!enabled || !ui.captionsEnabled}
							onChange={(value) =>
								void ui.setCaptionPrefs({ captionsSize: value as VoiceCaptionSize })
							}
						/>
					</div>
					<div>
						<div className="text-xs opacity-70 mb-1">Font</div>
						<ToggleButtonGroup
							theme={theme}
							value={ui.captionsFont}
							options={CAPTION_FONT_OPTIONS}
							disabled={!enabled || !ui.captionsEnabled}
							onChange={(value) =>
								void ui.setCaptionPrefs({ captionsFont: value as VoiceCaptionFont })
							}
						/>
					</div>
					<div className="flex items-center gap-3">
						<label className="text-xs opacity-70 w-16" htmlFor="acappella-caption-opacity">
							Backdrop
						</label>
						<input
							id="acappella-caption-opacity"
							type="range"
							min={MIN_CAPTION_OPACITY}
							max={MAX_CAPTION_OPACITY}
							step={0.05}
							disabled={!enabled || !ui.captionsEnabled}
							value={ui.captionsOpacity}
							onChange={(event) =>
								void ui.setCaptionPrefs({ captionsOpacity: Number(event.target.value) })
							}
							className="flex-1"
						/>
						<span className="text-xs tabular-nums opacity-70 w-12 text-right">
							{Math.round(ui.captionsOpacity * 100)}%
						</span>
					</div>
					<p className="text-xs opacity-70">
						At 0% the words float on their own with a soft shadow; at 100% they sit on a solid
						panel.
					</p>
				</SectionCard>
			</div>

			{/* -- Idle timeout -------------------------------------------------- */}
			<div data-setting-id="encore-a-cappella-idle-timeout">
				<SectionCard theme={theme}>
					<div>
						<div className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
							Idle timeout
						</div>
						<p className="text-xs opacity-70 mt-0.5 mb-2">
							How long a listening microphone stays open with nothing said into it. Long enough to
							think about how to phrase a request, short enough that a mic left open in an empty
							room goes cold before anyone forgets it is there.
						</p>
					</div>
					<div className="flex items-center gap-3">
						<input
							id="acappella-idle-timeout"
							aria-label="Idle timeout"
							type="range"
							min={MIN_IDLE_TIMEOUT_MS / 1000}
							max={MAX_IDLE_TIMEOUT_MS / 1000}
							step={5}
							disabled={!enabled}
							value={controls.idleTimeoutSeconds}
							onChange={(event) =>
								void controls.update({ idleTimeoutSeconds: Number(event.target.value) })
							}
							className="flex-1"
						/>
						<span className="text-xs tabular-nums opacity-70 w-12 text-right">
							{controls.idleTimeoutSeconds}s
						</span>
					</div>
				</SectionCard>
			</div>
		</div>
	);
}

export default VoiceOutputPanel;
