import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ImagePlus, PenLine, X } from 'lucide-react';
import type {
	Theme,
	ModalSaveOutcome,
	QueuedItem,
	QueuedItemEditPatch,
	QueuedTurnSettings,
} from '../types';
import { Modal, ModalFooter } from './ui/Modal';
import { FormInput } from './ui/FormInput';
import type { AgentDiscoveryRequest } from '../../shared/types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useImageAnnotatorStore } from './ImageAnnotator/imageAnnotatorStore';
import { addStagedImageIfUnique } from './InputArea/utils/stagedImages';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { captureException } from '../utils/sentry';
import { displayImageSrc } from '../utils/sessionImageSrc';
import { useSettingsStore } from '../stores/settingsStore';
import { selectActiveSession, selectSessionById, useSessionStore } from '../stores/sessionStore';
import { useKeyboardShortcutHelpers } from '../hooks/keyboard';
import { useResizableTextarea } from '../hooks/ui/useResizableTextarea';
import { createRetryableLazy, LazyBoundary } from './LazyBoundary';
type LightboxModalProps = React.ComponentProps<typeof import('./LightboxModal').LightboxModal>;
const LazyLightboxModal = createRetryableLazy<LightboxModalProps>(() =>
	import('./LightboxModal').then((m) => ({ default: m.LightboxModal }))
);
import { ModelEffortPills } from './InputArea/components/ModelEffortPills';
import { useModelEffortMenus } from './InputArea/hooks/useModelEffortMenus';
import {
	shownModelEffort,
	useAgentModelEffortOptions,
} from '../hooks/agent/useAgentModelEffortOptions';
import { useTabModelSourceBinding } from '../hooks/agent/useTabModelSourceBinding';
import {
	captureQueuedTurnSettings,
	projectTabProvider,
	queuedTurnPills,
} from '../utils/providerTabSessions';
import { withQueuedTurnTarget } from '../../shared/queuedTurnSettings';
import { isAutoModel } from '../../shared/autoModel';
import type { RunOnTarget } from '../../shared/local-models/run-on';
import { useAutoModelChoice } from '../hooks/agent/useAutoModelChoice';
import { autoTurnLabel, withAutoModelOption } from '../../shared/autoTurn';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { useCodexDaybreak } from '../hooks/agent/useCodexDaybreak';
import { flashDaybreakOff } from '../services/codexDaybreak';
import {
	codexDaybreakPatch,
	codexDaybreakPatchForModel,
	type CodexCyberAccessPatch,
} from '../../shared/codexCyberAccess';
import { isImeComposing } from '../utils/ime';
import { useModalSave } from '../hooks/ui/useModalSave';
import { ModalSaveError } from './ui/ModalSaveError';

interface QueuedItemEditModalProps {
	item: QueuedItem;
	theme: Theme;
	/**
	 * Agent this item is queued on. Supplies the provider whose model/effort
	 * options are offered, and the fallback settings shown when the item was
	 * queued by a build that predates `turnSettings`. Defaults to the active
	 * agent, which is correct for the inline chat list; the Execution Queue
	 * browser spans agents and passes the owning one explicitly.
	 */
	sessionId?: string;
	onClose: () => void;
	/**
	 * Save the edit. The modal closes only when it answers `saved`; a refused or failed save keeps
	 * the modal open with what the person typed and shows the reason in it, in every mode (a
	 * hosted agent's host answers it, a local or SSH agent's queue at once).
	 */
	onSave: (patch: QueuedItemEditPatch) => Promise<ModalSaveOutcome>;
	/**
	 * Offer this message's model and effort. Off for a group chat message: the room's
	 * moderator decides who runs it, so the agent under the room has no say.
	 */
	showTurnSettings?: boolean;
	/** Offer adding images (button and paste). Off where the receiver cannot read them. */
	allowImages?: boolean;
}

/**
 * QueuedItemEditModal - edit a queued message's prompt text and attached images
 * before it is sent. Add images via the file picker or paste, edit them in the
 * shared annotator, or remove them. Reuses the same image primitives as the
 * composer (annotator store, dedupe helper, FileReader flow) and renders its own
 * LightboxModal so the in-carousel hotkeys (Cmd+E annotate, Cmd+C copy, Delete,
 * arrow nav) operate on THIS modal's images rather than the composer's staged set.
 */
export function QueuedItemEditModal({
	item,
	theme,
	sessionId,
	onClose,
	onSave,
	showTurnSettings = true,
	allowImages = true,
}: QueuedItemEditModalProps) {
	const session = useSessionStore((s) =>
		sessionId ? selectSessionById(sessionId)(s) : (selectActiveSession(s) ?? undefined)
	);
	const [text, setText] = useState(item.text ?? '');
	const [images, setImages] = useState<string[]>(item.images ?? []);

	// Model/effort for THIS message. Seeded from the item's own capture; an item
	// from before the capture existed falls back to what the agent would run it
	// under right now, which is what it would actually have spawned with.
	const initialTurnSettings = useMemo<QueuedTurnSettings>(() => {
		if (item.turnSettings) return item.turnSettings;
		if (!session) return {};
		const tab = session.aiTabs?.find((t) => t.id === item.tabId);
		// The selection, not a resolution of it: an agent on Auto keeps the word.
		return captureQueuedTurnSettings(tab, session);
	}, [item.turnSettings, item.tabId, session]);
	const [turnSettings, setTurnSettings] = useState(initialTurnSettings);
	// A save closes the modal only once it landed; a refused one keeps the text and images here
	// and says why, in every mode.
	const { save, saving, saveError, clearSaveError } = useModalSave(
		() => onSave({ text, images, turnSettings }),
		onClose,
		'QueuedItemEditModal',
		[text, images, turnSettings]
	);
	const [draftOwner, setDraftOwner] = useState({ sessionId: session?.id, itemId: item.id });
	if (draftOwner.sessionId !== session?.id || draftOwner.itemId !== item.id) {
		// Reset before React commits this render: neither discovery nor Save may
		// pair the previous queued message's draft with a different owner.
		setDraftOwner({ sessionId: session?.id, itemId: item.id });
		setText(item.text ?? '');
		setImages(item.images ?? []);
		setTurnSettings(initialTurnSettings);
		clearSaveError();
	}

	// Options come from the agent's own provider, never a hardcoded list: Claude
	// Code's thinking levels and Codex's reasoning efforts are different sets.
	const tab = session?.aiTabs?.find((t) => t.id === item.tabId);
	const provider = useMemo(
		() => (session ? projectTabProvider(session, tab, turnSettings.provider) : undefined),
		[session, tab, turnSettings.provider]
	);
	const nativeAgent = provider?.agent;
	const discoveryContext = useMemo<AgentDiscoveryRequest['context'] | undefined>(
		() =>
			nativeAgent?.cwd?.trim()
				? {
						kind: 'draft',
						cwd: nativeAgent.cwd,
						customPath: nativeAgent.customPath,
						customEnvVars: nativeAgent.customEnvVars,
						// A captured undefined value means provider default, even if
						// the agent or tab has acquired an override since queuing.
						model: turnSettings.model,
						effort: turnSettings.effort,
						sessionSshRemoteConfig: nativeAgent.sessionSshRemoteConfig,
						sshRemoteId: nativeAgent.sshRemoteId,
					}
				: undefined,
		[
			nativeAgent?.id,
			nativeAgent?.toolType,
			nativeAgent?.cwd,
			nativeAgent?.customPath,
			nativeAgent?.customEnvVars,
			nativeAgent?.sessionSshRemoteConfig,
			nativeAgent?.sshRemoteId,
			item.id,
			item.tabId,
			turnSettings.model,
			turnSettings.effort,
		]
	);
	const providerOptions = useAgentModelEffortOptions(
		nativeAgent?.toolType,
		getSessionSshRemoteId(session),
		discoveryContext,
		session,
		{
			// Only this message's own capture. A field it leaves out means the provider
			// default, not whatever the live agent is set to now.
			model: turnSettings.model,
			effort: turnSettings.effort,
		}
	);
	const shownSettings = shownModelEffort(nativeAgent?.toolType, {
		model: turnSettings.model ?? providerOptions.defaultModel,
		effort: turnSettings.effort ?? providerOptions.defaultEffort,
	});
	const agentProgram = nativeAgent?.cyberAccessProgram;
	const daybreak = useCodexDaybreak(
		providerOptions.codexAccess,
		turnSettings.cyberAccessProgram === undefined ? agentProgram : turnSettings.cyberAccessProgram,
		agentProgram,
		providerOptions.defaultModel
	);
	// This item holds a whole value, not an override, so "follow the agent"
	// becomes the agent's program as it stands now.
	const daybreakSettings = (patch: CodexCyberAccessPatch | null) =>
		patch && { cyberAccessProgram: patch.cyberAccessProgram ?? agentProgram ?? null };
	const autoModel = useAutoModelChoice(nativeAgent);
	const offeredModels = daybreak?.models ?? providerOptions.models;
	const modelOptions = useMemo(
		() => withAutoModelOption(offeredModels, autoModel),
		[offeredModels, autoModel]
	);
	// The card's own readout of these settings, so the pill and the card name the same thing.
	const pills = queuedTurnPills(turnSettings);
	const onAuto = isAutoModel(turnSettings.model);
	// A source picked here is this message's, never the tab's. It takes the message off Auto,
	// which would choose the place itself.
	const pickSource = useCallback(
		(target: RunOnTarget) =>
			setTurnSettings((prev) => ({
				...withQueuedTurnTarget(prev, target),
				...(target.type === 'source' && isAutoModel(prev.model) ? { model: undefined } : {}),
			})),
		[]
	);
	const draftAgent = useMemo(
		() => nativeAgent && { ...nativeAgent, runOn: onAuto ? undefined : turnSettings.runOn },
		[nativeAgent, onAuto, turnSettings.runOn]
	);
	const modelSources = useTabModelSourceBinding(draftAgent, {
		session,
		tabId: item.tabId,
		onChange: pickSource,
	});
	const menus = useModelEffortMenus();
	// Currently-viewed image in the local carousel; null when the carousel is closed.
	const [lightboxImage, setLightboxImage] = useState<string | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const openAnnotator = useImageAnnotatorStore((s) => s.openAnnotator);

	// Reuse the app's shortcut matcher so Cmd+Y honors the user's binding. The
	// Modal root stops keydown propagation to the window-level global handler, so
	// this fires only while the modal is focused and never triggers background
	// state behind it. In-carousel keys (Cmd+E etc.) are owned by LightboxModal.
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const tabShortcuts = useSettingsStore((s) => s.tabShortcuts);
	const { isShortcut } = useKeyboardShortcutHelpers({ shortcuts, tabShortcuts });

	const resize = useResizableTextarea({
		sizeKey: 'queued-item-edit',
		minHeight: 80,
		externalRef: textareaRef,
	});

	// Put the caret at the end on open. The FOCUS itself is Modal's job via
	// initialFocusRef below: Modal auto-focuses on mount inside a
	// requestAnimationFrame, and with no initialFocusRef it focuses its own
	// overlay container. That frame lands after this effect, so focusing here
	// as well would be silently undone one frame later and the user would be
	// typing into a div - the whole point of this modal is the text box.
	useEffect(() => {
		const el = textareaRef.current;
		if (el) {
			el.selectionStart = el.value.length;
			el.selectionEnd = el.value.length;
		}
	}, []);

	const addImageFromDataUrl = (dataUrl: string) => {
		setImages((prev) =>
			addStagedImageIfUnique(prev, dataUrl, (m) =>
				notifyCenterFlash({ message: m, color: 'yellow' })
			)
		);
	};

	const readFilesAsImages = (files: File[]) => {
		files
			.filter((file) => file.type.startsWith('image/'))
			.forEach((file) => {
				const reader = new FileReader();
				reader.onload = (event) => {
					if (event.target?.result) addImageFromDataUrl(event.target.result as string);
				};
				reader.onerror = (event) => {
					captureException(reader.error ?? event, {
						extra: {
							component: 'QueuedItemEditModal',
							action: 'attachImage.readError',
							fileName: file.name,
						},
					});
					notifyCenterFlash({ message: 'Failed to attach image', color: 'red' });
				};
				reader.readAsDataURL(file);
			});
	};

	const handlePaste = (e: React.ClipboardEvent) => {
		if (!allowImages) return;
		const imageFiles = Array.from(e.clipboardData.items)
			.filter((it) => it.type.startsWith('image/'))
			.map((it) => it.getAsFile())
			.filter((f): f is File => f != null);
		if (imageFiles.length > 0) {
			e.preventDefault();
			readFilesAsImages(imageFiles);
		}
	};

	const trimmed = text.trim();
	const canSave = trimmed.length > 0 || images.length > 0;

	const handleSave = async () => {
		if (canSave) await save();
	};

	// Open the annotator on a specific image; the edited PNG replaces it in place.
	const annotateImage = (img: string) => {
		openAnnotator(img, (newDataUrl) =>
			setImages((prev) => prev.map((s) => (s === img ? newDataUrl : s)))
		);
	};

	// Cmd/Ctrl+Enter saves from anywhere in the body, including the textarea where
	// plain Enter has to stay a newline. Parity with the composer: Cmd+Y opens the
	// carousel on the first image; once inside, LightboxModal owns the in-carousel
	// keys (Cmd+E annotate, Cmd+C copy, Delete/Backspace remove, arrows navigate).
	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) {
			e.preventDefault();
			e.stopPropagation();
			void handleSave();
			return;
		}
		if (images.length === 0) return;
		if (isShortcut(e.nativeEvent, 'openImageCarousel')) {
			e.preventDefault();
			setLightboxImage(images[0]);
		}
	};

	// Portal to document.body so the Modal's `fixed inset-0` backdrop resolves
	// against the viewport, not the transformed/`contain`-ing main-panel ancestor
	// this modal is mounted under (the transcript row uses content-visibility and
	// the panel chain applies filters, both of which create a containing block for
	// fixed descendants). Without the portal the backdrop is clipped to the center
	// column - the left/right bars stay bright and the card is cut off at the
	// right-panel edge. Same pattern as CueHelpModal and other portaled modals.
	return createPortal(
		<>
			<Modal
				theme={theme}
				title="Edit Queued Message"
				priority={MODAL_PRIORITIES.QUEUED_ITEM_EDIT}
				zIndex={95}
				width={560}
				initialFocusRef={textareaRef}
				onClose={onClose}
				footer={
					<ModalFooter
						theme={theme}
						onCancel={onClose}
						onConfirm={() => void handleSave()}
						confirmLabel={saving ? 'Saving...' : 'Save'}
						confirmDisabled={!canSave || saving}
					/>
				}
			>
				<div onPaste={handlePaste} onKeyDown={handleKeyDown}>
					<textarea
						ref={textareaRef}
						value={text}
						onChange={(e) => setText(e.target.value)}
						rows={6}
						placeholder="Message to send…"
						className="w-full rounded-md border p-3 text-sm resize-y outline-none scrollbar-thin focus:ring-1"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							...resize.style,
						}}
					/>
					<ModalSaveError theme={theme} reason={saveError} />

					{/* Image strip: annotate / remove / click-to-view */}
					{images.length > 0 && (
						<div className="flex gap-2 mt-3 pb-2 overflow-x-auto overflow-y-visible scrollbar-thin">
							{images.map((img, idx) => (
								<div
									key={img}
									className="relative group shrink-0 flex items-center justify-center"
									style={{ minWidth: '64px' }}
								>
									<button
										type="button"
										className="p-0 bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
										onClick={() => setLightboxImage(img)}
										title="Click to view full size"
									>
										<img
											src={displayImageSrc(img)}
											alt={`Attachment ${idx + 1}`}
											className="h-16 rounded border cursor-pointer hover:opacity-80 transition-opacity block"
											style={{
												borderColor: theme.colors.border,
												objectFit: 'contain',
												maxWidth: '200px',
											}}
										/>
									</button>
									<button
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											annotateImage(img);
										}}
										title="Annotate image"
										aria-label="Annotate image"
										className="absolute top-0.5 left-0.5 bg-black/60 text-white rounded-full p-1 shadow-md hover:bg-black/80 transition-colors opacity-90 hover:opacity-100 outline-none focus-visible:ring-2 focus-visible:ring-white"
									>
										<PenLine className="w-3 h-3" />
									</button>
									<button
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											setImages((prev) => prev.filter((x) => x !== img));
										}}
										title={`Remove image ${idx + 1}`}
										aria-label={`Remove image ${idx + 1}`}
										className="absolute top-0.5 right-0.5 bg-red-500 text-white rounded-full p-1 shadow-md hover:bg-red-600 transition-colors opacity-90 hover:opacity-100 outline-none focus-visible:ring-2 focus-visible:ring-white"
									>
										<X className="w-3 h-3" />
									</button>
								</div>
							))}
						</div>
					)}

					{/* One control row: Add image on the left, this message's model/effort
					    pills right-justified. Same pills as the composer, so the options,
					    styling and menu behaviour cannot drift. The pills render nothing
					    when the provider offers neither, which leaves the button alone. */}
					<div className="flex flex-wrap items-center gap-2 mt-3">
						{allowImages && (
							<button
								type="button"
								onClick={() => fileInputRef.current?.click()}
								className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-medium hover:opacity-80 transition-opacity"
								style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
							>
								<ImagePlus className="w-4 h-4" />
								Add image
							</button>
						)}
						<div className="flex items-center gap-2 ml-auto">
							<ModelEffortPills
								isVisible={showTurnSettings && nativeAgent?.toolType !== 'grok'}
								theme={theme}
								menuAlign="end"
								provider={nativeAgent?.toolType}
								currentModel={shownSettings.model}
								runOn={pills.auto ? undefined : pills.runOn}
								autoLabel={pills.auto && autoTurnLabel(pills.auto, pills)}
								modelSources={modelSources}
								modelPickLeavesSource
								currentEffort={shownSettings.effort}
								availableModels={modelOptions}
								autoModelTitle={autoModel?.title}
								daybreak={daybreak}
								onDaybreakChange={(on) =>
									daybreak &&
									setTurnSettings((prev) => ({
										...prev,
										...daybreakSettings(codexDaybreakPatch(daybreak, on)),
									}))
								}
								availableEfforts={providerOptions.efforts}
								onModelChange={(model) => {
									const patch = codexDaybreakPatchForModel(daybreak, model);
									// A frozen source would replace the model picked here, so the pick leaves it.
									setTurnSettings((prev) => ({
										...withQueuedTurnTarget(prev, { type: 'provider' }),
										model: model || undefined,
										...daybreakSettings(patch),
									}));
									if (patch) flashDaybreakOff(model || (daybreak?.inheritedModel ?? ''), 'message');
								}}
								onEffortChange={(effort) =>
									setTurnSettings((prev) => ({ ...prev, effort: effort || undefined }))
								}
								onRefreshModels={providerOptions.refreshModels}
								refreshingModels={providerOptions.refreshingModels}
								{...menus}
							/>
						</div>
					</div>
					{showTurnSettings && nativeAgent?.toolType === 'grok' && (
						<div className="grid grid-cols-2 gap-3 mt-3">
							{(['model', 'effort'] as const).map((key) => {
								const options = key === 'model' ? providerOptions.models : providerOptions.efforts;
								const status =
									key === 'model' ? providerOptions.modelStatus : providerOptions.effortStatus;
								return (
									<FormInput
										key={key}
										theme={theme}
										label={key === 'model' ? 'Model for this message' : 'Effort for this message'}
										value={turnSettings[key] ?? ''}
										onChange={(value) =>
											setTurnSettings((prev) => ({ ...prev, [key]: value || undefined }))
										}
										placeholder="Use provider default"
										helperText={
											status === 'discovered'
												? undefined
												: status === 'configured-fallback'
													? 'Options unavailable; configured value retained. Enter a supported value.'
													: 'Options unavailable. Enter a supported value or leave blank for default.'
										}
										addon={
											status === 'discovered' && options.length > 0 ? (
												<select
													aria-label={`Suggested ${key} values for this message`}
													value=""
													onChange={(e) => {
														const value = e.target.value;
														setTurnSettings((prev) => ({ ...prev, [key]: value || undefined }));
													}}
													style={{
														backgroundColor: theme.colors.bgMain,
														color: theme.colors.textMain,
													}}
												>
													<option value="" disabled>
														Suggestions
													</option>
													{options.map((value) => (
														<option key={value} value={value}>
															{value || '(default)'}
														</option>
													))}
												</select>
											) : undefined
										}
									/>
								);
							})}
						</div>
					)}
					<input
						ref={fileInputRef}
						type="file"
						accept="image/*"
						multiple
						className="hidden"
						onChange={(e) => {
							readFilesAsImages(Array.from(e.target.files || []));
							e.target.value = '';
						}}
					/>
				</div>
			</Modal>

			{/* Local carousel: renders above the edit modal (zIndex 95) and below the
			    annotator (zIndex 160+). Isolated inside a LazyBoundary so a failed
			    chunk download never unmounts QueuedItemEditModal or loses unsaved
			    edits, and a slow download offers a dismissible loading state instead
			    of an empty blocking overlay. */}
			<LazyBoundary
				fallback={
					lightboxImage ? (
						<div
							role="dialog"
							aria-label="Loading image viewer"
							className="fixed inset-0 flex items-center justify-center bg-black/70"
							style={{ zIndex: 100 }}
							onClick={() => setLightboxImage(null)}
						>
							<div
								className="flex items-center gap-3 rounded-lg border px-4 py-3 text-xs shadow-lg"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								onClick={(e) => e.stopPropagation()}
							>
								<span>Loading image viewer...</span>
								<button
									type="button"
									onClick={() => setLightboxImage(null)}
									className="px-2 py-1 rounded border text-xs font-medium hover:opacity-80 transition-opacity"
									style={{
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
								>
									Cancel
								</button>
							</div>
						</div>
					) : null
				}
				errorFallback={(retry) =>
					lightboxImage ? (
						<div
							role="dialog"
							aria-label="Image viewer failed to load"
							className="fixed inset-0 flex items-center justify-center bg-black/70"
							style={{ zIndex: 100 }}
							onClick={() => {
								retry();
								setLightboxImage(null);
							}}
						>
							<div
								className="flex flex-col items-center gap-3 rounded-lg border px-5 py-4 text-center text-xs shadow-lg max-w-xs"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								onClick={(e) => e.stopPropagation()}
							>
								<span>Could not load the image viewer. Your message edits are safe.</span>
								<div className="flex items-center gap-2">
									<button
										type="button"
										onClick={retry}
										className="px-2.5 py-1 rounded border text-xs font-medium hover:opacity-80 transition-opacity"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										Retry
									</button>
									<button
										type="button"
										onClick={() => {
											retry();
											setLightboxImage(null);
										}}
										className="px-2.5 py-1 rounded text-xs font-medium hover:opacity-80 transition-opacity"
										style={{
											backgroundColor: theme.colors.bgActivity,
											color: theme.colors.textDim,
										}}
									>
										Dismiss
									</button>
								</div>
							</div>
						</div>
					) : null
				}
			>
				{lightboxImage && (
					<div className="fixed inset-0" style={{ zIndex: 100 }}>
						<LazyLightboxModal
							image={lightboxImage}
							stagedImages={images}
							theme={theme}
							onClose={() => setLightboxImage(null)}
							onNavigate={(img) => setLightboxImage(img)}
							onDelete={(img) => setImages((prev) => prev.filter((x) => x !== img))}
							onUpdateImage={(oldImg, newDataUrl) =>
								setImages((prev) => prev.map((x) => (x === oldImg ? newDataUrl : x)))
							}
						/>
					</div>
				)}
			</LazyBoundary>
		</>,
		document.body
	);
}
