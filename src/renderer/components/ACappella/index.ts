/**
 * A Cappella renderer surfaces.
 *
 * The HUD is the only thing outside this folder should mount that TALKS to the
 * service: it owns the event subscription (one subscriber, or every event
 * applies twice) and renders the controls, the transcript, and the dev harness
 * itself. `VoiceDock` and `VoiceCaptions` are the exceptions: they only read
 * store state (the dock starts and stops through the shared mic service) and
 * are the session's home at the foot of the Left Bar and over the workspace.
 */

export { VoiceHud, DEV_HARNESS_STORAGE_KEY, type VoiceHudProps } from './VoiceHud';
export { VoiceDock, VoiceDockButton } from './VoiceDock';
export { VoiceCaptions } from './VoiceCaptions';
export { VoiceHudControls, type VoiceHudControlsProps } from './VoiceHudControls';
export { VoiceIndicator, type VoiceIndicatorProps, meterFill } from './VoiceIndicator';
export { VoiceTranscript, type VoiceTranscriptProps } from './VoiceTranscript';
export { VoiceDevHarness, type VoiceDevHarnessProps } from './VoiceDevHarness';
export { VoiceInputPicker, type VoiceInputPickerProps } from './VoiceInputPicker';
export {
	useVoiceInputDevices,
	deviceLabel,
	type VoiceInputDevice,
	type VoiceInputDevicesState,
} from './useVoiceInputDevices';
export { useVoiceScope, type VoiceScopeDisplay } from './useVoiceScope';
export { useVoiceSession, type VoiceSessionActions } from './useVoiceSession';
