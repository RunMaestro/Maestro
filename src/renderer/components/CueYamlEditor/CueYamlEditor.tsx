/**
 * CueYamlEditor - Modal for editing .maestro/cue.yaml configuration.
 *
 * Thin shell: load/save, validation, modal coordination.
 * Sub-components handle YAML editing, AI chat, and pattern browsing.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
	CheckCircle,
	XCircle,
	Zap,
	LayoutDashboard,
	GitFork,
	X,
	ShieldAlert,
	ShieldOff,
} from 'lucide-react';
import { GhostIconButton } from '../ui/GhostIconButton';
import type { CuePattern } from '../../constants/cuePatterns';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import { Modal, ModalFooter } from '../ui/Modal';
import { ConfirmModal } from '../ConfirmModal';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import { useModalStore, selectModalOpen } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';
import { CUE_YAML_TEMPLATE } from '../../constants/cueYamlDefaults';
import { useCueAiChat } from '../../hooks/cue/useCueAiChat';
import { PatternPicker } from './PatternPicker';
import { PatternPreviewModal } from './PatternPreviewModal';
import { CueAiChat } from './CueAiChat';
import { YamlTextEditor } from './YamlTextEditor';
import { applyYamlSafeFix } from './YamlPolicyPanel';
import { CuePolicyRiskModal } from '../CueModal/policy/CuePolicyRiskModal';
import { CuePolicyCriticalModal } from '../CueModal/policy/CuePolicyCriticalModal';
import { cueService } from '../../services/cue';
import { captureException } from '../../utils/sentry';
import { notifyToast } from '../../stores/notificationStore';

interface CueYamlEditorProps {
	isOpen: boolean;
	onClose: () => void;
	projectRoot: string;
	sessionId: string;
	theme: Theme;
}

export function CueYamlEditor({
	isOpen,
	onClose,
	projectRoot,
	sessionId,
	theme,
}: CueYamlEditorProps) {
	const [yamlContent, setYamlContent] = useState('');
	const [originalContent, setOriginalContent] = useState('');
	// The cue.yaml text on disk when the document was loaded (`null`: no file),
	// sent with the save so a file another writer changed since then is not
	// overwritten. `undefined` when the read failed: the save is not checked.
	const diskBaseRef = useRef<string | null | undefined>(undefined);
	// True when the last read failed: the editor shows the template, which is not
	// the file, so Save stays disabled until a read succeeds.
	const [readFailed, setReadFailed] = useState(false);
	const [validationErrors, setValidationErrors] = useState<string[]>([]);
	const [isValid, setIsValid] = useState(true);
	const [loading, setLoading] = useState(true);
	const [policyViolations, setPolicyViolations] = useState<CuePolicyViolation[]>([]);
	const [policyChecking, setPolicyChecking] = useState(false);
	const [policyError, setPolicyError] = useState<string | null>(null);
	const [pendingPolicyReview, setPendingPolicyReview] = useState<{
		violations: CuePolicyViolation[];
		saveAfterGrant: boolean;
		yamlSnapshot?: string;
	} | null>(null);
	const [confirmDialog, setConfirmDialog] = useState<{
		title: string;
		message: string;
		confirmLabel: string;
		onConfirm: () => void;
	} | null>(null);

	const validateTimerRef = useRef<ReturnType<typeof setTimeout>>();
	const yamlContentRef = useRef(yamlContent);
	yamlContentRef.current = yamlContent;
	const isValidRef = useRef(isValid);
	isValidRef.current = isValid;
	const validationErrorsRef = useRef(validationErrors);
	validationErrorsRef.current = validationErrors;
	const mountedRef = useRef(true);
	const evalSeqRef = useRef(0);
	const lastEvaluatedRef = useRef<{
		content: string;
		valid: boolean;
		errors: string[];
		violations: CuePolicyViolation[];
		policyError: string | null;
	} | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const session = useSessionStore(selectSessionById(sessionId));

	const evaluateDraft = useCallback(
		async (
			content: string,
			options?: {
				skipValidate?: boolean;
				knownValid?: boolean;
				knownErrors?: string[];
				logOperation?: string;
			}
		): Promise<{
			content: string;
			valid: boolean;
			errors: string[];
			violations: CuePolicyViolation[];
			policyError: string | null;
		} | null> => {
			if (validateTimerRef.current) {
				clearTimeout(validateTimerRef.current);
				validateTimerRef.current = undefined;
			}
			const seq = ++evalSeqRef.current;

			let valid = options?.knownValid ?? isValidRef.current;
			let errors = options?.knownErrors ?? validationErrorsRef.current;

			if (!options?.skipValidate) {
				try {
					const validationResult = await cueService.validateYaml(content);
					valid = validationResult.valid;
					errors = validationResult.errors;
				} catch (err: unknown) {
					if (options?.logOperation) {
						captureException(err, {
							extra: { operation: options.logOperation, projectRoot },
						});
					}
					valid = false;
					errors = options?.logOperation
						? [`Failed to validate YAML: ${err instanceof Error ? err.message : String(err)}`]
						: ['Failed to validate YAML'];
					if (
						!mountedRef.current ||
						seq !== evalSeqRef.current ||
						yamlContentRef.current !== content
					) {
						return null;
					}
					isValidRef.current = valid;
					validationErrorsRef.current = errors;
					setIsValid(valid);
					setValidationErrors(errors);
					setPolicyChecking(false);
					const failedValidation = {
						content,
						valid,
						errors,
						violations: [] as CuePolicyViolation[],
						policyError: null,
					};
					lastEvaluatedRef.current = failedValidation;
					return failedValidation;
				}
				if (
					!mountedRef.current ||
					seq !== evalSeqRef.current ||
					yamlContentRef.current !== content
				) {
					return null;
				}
				isValidRef.current = valid;
				validationErrorsRef.current = errors;
				setIsValid(valid);
				setValidationErrors(errors);
			}

			const evaluateConfig =
				typeof window !== 'undefined' ? window.maestro?.cuePolicy?.evaluateConfig : undefined;
			if (!evaluateConfig) {
				if (
					!mountedRef.current ||
					seq !== evalSeqRef.current ||
					yamlContentRef.current !== content
				) {
					return null;
				}
				const clean = {
					content,
					valid,
					errors,
					violations: [] as CuePolicyViolation[],
					policyError: null,
				};
				lastEvaluatedRef.current = clean;
				setPolicyViolations([]);
				setPolicyError(null);
				setPolicyChecking(false);
				return clean;
			}

			setPolicyChecking(true);
			try {
				const result = await evaluateConfig({
					yamlText: content,
					projectRoot,
					sessionId,
					chokePoint: 'config-save',
				});
				if (
					!mountedRef.current ||
					seq !== evalSeqRef.current ||
					yamlContentRef.current !== content
				) {
					return null;
				}
				const violations = Array.isArray(result?.violations) ? result.violations : [];
				const evaluated = {
					content,
					valid,
					errors,
					violations,
					policyError: null,
				};
				lastEvaluatedRef.current = evaluated;
				setPolicyViolations(violations);
				setPolicyError(null);
				setPolicyChecking(false);
				return evaluated;
			} catch (err: unknown) {
				if (
					!mountedRef.current ||
					seq !== evalSeqRef.current ||
					yamlContentRef.current !== content
				) {
					return null;
				}
				const message = err instanceof Error ? err.message : 'Policy verification failed';
				const failed = {
					content,
					valid,
					errors,
					violations: [] as CuePolicyViolation[],
					policyError: message,
				};
				lastEvaluatedRef.current = failed;
				setPolicyViolations([]);
				setPolicyError(message);
				setPolicyChecking(false);
				return failed;
			}
		},
		[projectRoot, sessionId]
	);

	const runPolicyEvaluation = useCallback(
		async (content: string) => {
			await evaluateDraft(content, {
				skipValidate: true,
				knownValid: isValidRef.current,
				knownErrors: validationErrorsRef.current,
			});
		},
		[evaluateDraft]
	);

	// If the CueModal dashboard is NOT open, we were opened directly (e.g., from agent context menu).
	// In that case, show nav buttons to jump to Dashboard or Pipeline Graph.
	const cueModalOpen = useModalStore(selectModalOpen('cueModal'));
	const openedDirectly = !cueModalOpen;

	// Load existing YAML on mount
	useEffect(() => {
		if (!isOpen) return;
		let cancelled = false;

		async function loadYaml() {
			setLoading(true);
			try {
				const content = await cueService.readYaml(projectRoot, sessionId);
				if (cancelled) return;
				diskBaseRef.current = content;
				setReadFailed(false);
				const initial = content ?? CUE_YAML_TEMPLATE;
				yamlContentRef.current = initial;
				lastEvaluatedRef.current = null;
				setYamlContent(initial);
				setOriginalContent(initial);
				await evaluateDraft(initial, { logOperation: 'cueYamlEditor.loadValidate' });
			} catch (err: unknown) {
				if (cancelled) return;
				captureException(err, { extra: { operation: 'cueYamlEditor.loadRead', projectRoot } });
				yamlContentRef.current = CUE_YAML_TEMPLATE;
				lastEvaluatedRef.current = null;
				diskBaseRef.current = undefined;
				setReadFailed(true);
				setYamlContent(CUE_YAML_TEMPLATE);
				setOriginalContent(CUE_YAML_TEMPLATE);
			} finally {
				if (!cancelled) setLoading(false);
			}
		}

		loadYaml();
		return () => {
			cancelled = true;
		};
	}, [isOpen, projectRoot, sessionId, evaluateDraft]);

	// Debounced validation + policy evaluation
	const validateYaml = useCallback(
		(content: string) => {
			if (validateTimerRef.current) {
				clearTimeout(validateTimerRef.current);
			}
			validateTimerRef.current = setTimeout(() => {
				validateTimerRef.current = undefined;
				void evaluateDraft(content);
			}, 500);
		},
		[evaluateDraft]
	);

	// Cleanup validation timer
	useEffect(() => {
		return () => {
			if (validateTimerRef.current) {
				clearTimeout(validateTimerRef.current);
			}
		};
	}, []);

	const handleYamlChange = useCallback(
		(value: string) => {
			yamlContentRef.current = value;
			// Invalidate any in-flight evaluation for the previous draft.
			evalSeqRef.current += 1;
			setYamlContent(value);
			validateYaml(value);
		},
		[validateYaml]
	);

	const floorViolations = useMemo(
		() => policyViolations.filter((v) => v.tier === 0),
		[policyViolations]
	);
	const elevatedViolations = useMemo(
		() => policyViolations.filter((v) => v.tier >= 2),
		[policyViolations]
	);
	const pendingModalSessionId = useMemo(() => {
		if (!pendingPolicyReview) return sessionId;
		const violationSessionIds = Array.from(
			new Set(
				pendingPolicyReview.violations
					.map((v) => v.sessionId?.trim())
					.filter((id): id is string => Boolean(id))
			)
		);
		if (violationSessionIds.length === 1) return violationSessionIds[0];
		if (violationSessionIds.length > 1) return undefined;
		return sessionId;
	}, [pendingPolicyReview, sessionId]);

	const executeWriteAndClose = useCallback(
		async (contentToWrite?: string) => {
			const content = contentToWrite ?? yamlContentRef.current;
			const baseContent = diskBaseRef.current;
			// No base means the load failed: saving could overwrite a file this
			// editor never saw.
			if (baseContent === undefined) return;
			// The raw editor shows the whole file, including subscriptions owned by
			// agents on another install, so it writes exactly what the user typed.
			const result = await cueService.writeYaml(projectRoot, content, undefined, sessionId, {
				preserveForeign: false,
				baseContent,
			});
			if (result.conflict) {
				// Another writer (a Scheduled Tasks edit, a toggle, an agent's setup)
				// changed the file after this editor loaded it. Saving would discard
				// that change, so nothing was written; keep the editor open.
				notifyToast({
					type: 'warning',
					title: 'cue.yaml changed on disk',
					message:
						'Another change landed after the editor loaded this file, so your edits were not saved. Copy them, reopen the editor, and apply them to the current file.',
				});
				return;
			}
			// Write succeeded, so the YAML IS on disk - but if refreshSession
			// fails the engine keeps serving the stale config until the next app
			// start. Surface that as a toast so the user knows to retry rather
			// than thinking the save silently reverted.
			try {
				await cueService.refreshSession(sessionId, projectRoot);
			} catch (err) {
				captureException(err, {
					extra: { operation: 'cueYamlEditor.refreshSession', projectRoot, sessionId },
				});
				notifyToast({
					type: 'warning',
					title: 'Cue config saved but engine did not reload',
					message:
						err instanceof Error
							? `${err.message} - reopen the editor to retry.`
							: 'Reopen the editor to retry the reload.',
				});
			}
			onClose();
		},
		[projectRoot, sessionId, onClose]
	);

	const handleSave = useCallback(async () => {
		// A file that could not be read has no base to save against: saving would
		// overwrite whatever is on disk with the template.
		if (readFailed || diskBaseRef.current === undefined) return;
		const draftToSave = yamlContentRef.current;
		const evalResult =
			lastEvaluatedRef.current && lastEvaluatedRef.current.content === draftToSave
				? lastEvaluatedRef.current
				: await evaluateDraft(draftToSave);
		if (!evalResult || yamlContentRef.current !== draftToSave) {
			return;
		}
		if (
			!evalResult.valid ||
			evalResult.policyError ||
			evalResult.violations.some((v) => v.tier === 0)
		) {
			return;
		}
		const currentElevated = evalResult.violations.filter((v) => v.tier >= 2);
		if (currentElevated.length > 0) {
			setPendingPolicyReview({
				violations: currentElevated,
				saveAfterGrant: true,
				yamlSnapshot: draftToSave,
			});
			return;
		}
		await executeWriteAndClose(draftToSave);
	}, [evaluateDraft, executeWriteAndClose, readFailed]);

	const handleApplySafeFix = useCallback(
		(violation: CuePolicyViolation) => {
			const current = yamlContentRef.current;
			const patched = applyYamlSafeFix(current, violation);
			if (patched !== current) {
				yamlContentRef.current = patched;
				evalSeqRef.current += 1;
				setYamlContent(patched);
				void evaluateDraft(patched);
			}
		},
		[evaluateDraft]
	);

	const handleFlexTier1 = useCallback(
		async (violation: CuePolicyViolation) => {
			const grantTier1 = window.maestro?.cuePolicy?.grantTier1Waiver;
			if (!grantTier1) return;
			try {
				await grantTier1({
					policyId: violation.policyId,
					scope: violation.allowedScopes.includes('subscription')
						? 'subscription'
						: (violation.allowedScopes[0] ?? 'once'),
					projectRoot,
					sessionId: violation.sessionId ?? sessionId,
					subscriptionName: violation.blastRadius.affectedSubscriptions[0],
					configHash: violation.configHash,
					subscriptionHash: violation.subscriptionHash,
					overrideValue: violation.currentValue,
					reason: 'Flexed inline from YAML editor',
				});
				notifyToast({
					color: 'green',
					title: 'Guardrail flexed',
					message: `${violation.policyId} flexed for this configuration.`,
				});
				await runPolicyEvaluation(yamlContent);
			} catch (err) {
				notifyToast({
					color: 'red',
					title: 'Could not flex guardrail',
					message: err instanceof Error ? err.message : 'Waiver request failed.',
				});
			}
		},
		[projectRoot, sessionId, yamlContent, runPolicyEvaluation]
	);

	// Pattern preview state
	const [previewPattern, setPreviewPattern] = useState<CuePattern | null>(null);

	const refreshYamlFromDisk = useCallback(async () => {
		try {
			const content = await cueService.readYaml(projectRoot, sessionId);
			// `if (content)` would skip an intentionally empty YAML - an empty
			// string is a legitimate result (e.g. user cleared the file) and
			// should still trigger state updates and revalidation. Only skip
			// when the read returned null (no file on disk).
			if (content != null) {
				yamlContentRef.current = content;
				lastEvaluatedRef.current = null;
				diskBaseRef.current = content;
				setReadFailed(false);
				setYamlContent(content);
				setOriginalContent(content);
				await evaluateDraft(content, { logOperation: 'cueYamlEditor.refreshValidate' });
			}
		} catch (err: unknown) {
			captureException(err, { extra: { operation: 'cueYamlEditor.refreshRead', projectRoot } });
		}
	}, [projectRoot, sessionId, evaluateDraft]);

	// AI chat hook
	const {
		chatMessages,
		chatInput,
		setChatInput,
		chatBusy,
		chatEndRef,
		handleChatSend,
		handleChatKeyDown,
	} = useCueAiChat({
		sessionId,
		projectRoot,
		isOpen,
		onYamlRefresh: refreshYamlFromDisk,
	});

	const handleNavigateToCueModal = useCallback(
		(tab: 'dashboard' | 'pipeline') => {
			const proceed = () => {
				onClose();
				useModalStore.getState().openModal('cueModal', { initialTab: tab });
			};
			if (chatBusy) {
				setConfirmDialog({
					title: 'Cancel AI Assist',
					message: 'AI assist is still working. Leave and cancel the operation?',
					confirmLabel: 'Leave',
					onConfirm: proceed,
				});
				return;
			}
			const isDirty = yamlContent !== originalContent;
			if (isDirty) {
				setConfirmDialog({
					title: 'Discard Unsaved Changes',
					message: 'You have unsaved changes. Discard them?',
					confirmLabel: 'Discard',
					onConfirm: proceed,
				});
				return;
			}
			proceed();
		},
		[onClose, chatBusy, yamlContent, originalContent]
	);

	const handleClose = useCallback(() => {
		if (chatBusy) {
			setConfirmDialog({
				title: 'Cancel AI Assist',
				message: 'AI assist is still working. Close and cancel the operation?',
				confirmLabel: 'Close',
				onConfirm: onClose,
			});
			return;
		}
		const isDirty = yamlContent !== originalContent;
		if (isDirty) {
			setConfirmDialog({
				title: 'Discard Unsaved Changes',
				message: 'You have unsaved changes. Discard them?',
				confirmLabel: 'Discard',
				onConfirm: onClose,
			});
			return;
		}
		onClose();
	}, [yamlContent, originalContent, chatBusy, onClose]);

	if (!isOpen) return null;

	const isDirty = yamlContent !== originalContent;
	const modalTitle = `Edit .maestro/cue.yaml${session?.name ? ` - ${session.name}` : ''}`;

	// Custom header with nav buttons when opened directly (not from CueModal)
	const directNavHeader = openedDirectly ? (
		<div
			className="p-4 border-b flex phone:flex-wrap items-center justify-between gap-2 shrink-0"
			style={{ borderColor: theme.colors.border }}
		>
			{/* `contents` on a phone, so the nav buttons take a row of their own
			    and the close button stays beside the title. */}
			<div className="flex phone:contents items-center gap-2 min-w-0">
				<Zap className="w-4 h-4" style={{ color: CUE_COLOR }} />
				<h2
					className="text-sm font-bold phone:flex-1 phone:min-w-0 phone:truncate"
					style={{ color: theme.colors.textMain }}
				>
					{modalTitle}
				</h2>

				{/* Nav buttons to jump to CueModal views */}
				<div
					className="flex items-center gap-1 ml-3 phone:ml-0 phone:order-last phone:basis-full rounded-md p-0.5 whitespace-nowrap"
					style={{ backgroundColor: theme.colors.bgActivity }}
				>
					<button
						onClick={() => handleNavigateToCueModal('dashboard')}
						className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium transition-colors hover:opacity-80"
						style={{ color: theme.colors.textDim }}
					>
						<LayoutDashboard className="w-3.5 h-3.5" />
						Dashboard
					</button>
					<button
						onClick={() => handleNavigateToCueModal('pipeline')}
						className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium transition-colors hover:opacity-80"
						style={{ color: theme.colors.textDim }}
					>
						<GitFork className="w-3.5 h-3.5" />
						Pipeline Graph
					</button>
				</div>
			</div>
			<GhostIconButton onClick={handleClose} ariaLabel="Close modal" color={theme.colors.textDim}>
				<X className="w-4 h-4" />
			</GhostIconButton>
		</div>
	) : undefined;

	return (
		<>
			<Modal
				theme={theme}
				title={modalTitle}
				priority={MODAL_PRIORITIES.CUE_YAML_EDITOR}
				onClose={handleClose}
				width={1200}
				maxHeight="85vh"
				resizeKey="cue-yaml-editor"
				closeOnBackdropClick={false}
				headerIcon={<Zap className="w-4 h-4" style={{ color: CUE_COLOR }} />}
				customHeader={directNavHeader}
				testId="cue-yaml-editor"
				footer={
					<div className="flex phone:flex-wrap items-center justify-between gap-2 w-full">
						<div className="flex items-center gap-2 text-xs">
							{readFailed ? (
								<>
									<XCircle className="w-3.5 h-3.5" style={{ color: theme.colors.error }} />
									<span style={{ color: theme.colors.error }}>
										Could not read cue.yaml; saving is disabled. Reopen the editor to retry.
									</span>
								</>
							) : !isValid ? (
								<>
									<XCircle className="w-3.5 h-3.5" style={{ color: theme.colors.error }} />
									<span style={{ color: theme.colors.error }}>
										{validationErrors.length} error{validationErrors.length !== 1 ? 's' : ''}
									</span>
								</>
							) : floorViolations.length > 0 ? (
								<>
									<ShieldOff className="w-3.5 h-3.5" style={{ color: theme.colors.error }} />
									<span style={{ color: theme.colors.error }}>
										{floorViolations.length} hard{' '}
										{floorViolations.length === 1 ? 'floor blocks' : 'floors block'} save
									</span>
								</>
							) : elevatedViolations.length > 0 ? (
								<>
									<ShieldAlert className="w-3.5 h-3.5" style={{ color: theme.colors.warning }} />
									<span style={{ color: theme.colors.warning }}>
										{elevatedViolations.length} policy{' '}
										{elevatedViolations.length === 1 ? 'risk needs' : 'risks need'} consent
									</span>
								</>
							) : (
								<>
									<CheckCircle className="w-3.5 h-3.5" style={{ color: theme.colors.success }} />
									<span style={{ color: theme.colors.success }}>Valid YAML</span>
								</>
							)}
						</div>
						<div className="flex items-center gap-2 shrink-0 ml-auto">
							<ModalFooter
								theme={theme}
								onCancel={handleClose}
								cancelLabel="Exit"
								onConfirm={handleSave}
								confirmLabel={
									floorViolations.length > 0
										? `Fix ${floorViolations.length} hard ${floorViolations.length === 1 ? 'floor' : 'floors'} to save`
										: elevatedViolations.length > 0
											? `Review & Save (${elevatedViolations.length})`
											: 'Save'
								}
								confirmDisabled={
									!isValid ||
									readFailed ||
									!isDirty ||
									chatBusy ||
									floorViolations.length > 0 ||
									Boolean(policyError)
								}
							/>
						</div>
					</div>
				}
			>
				{loading ? (
					<div className="text-center py-12 text-sm" style={{ color: theme.colors.textDim }}>
						Loading YAML...
					</div>
				) : (
					// Two columns on a desktop. A phone stacks them and lets the modal scroll,
					// so neither the chat nor the YAML is squeezed into a third of the width.
					<div
						className="flex gap-4 phone:flex-col phone:!h-auto phone:!max-h-none"
						style={{ height: 'calc(85vh - 140px)', maxHeight: 600 }}
					>
						{/* Left side: Patterns + AI Chat (35%) */}
						<div
							className="flex flex-col gap-3 overflow-hidden phone:!w-full phone:h-[60vh] phone:shrink-0"
							style={{ width: '35%' }}
						>
							<h3
								className="text-xs font-bold uppercase tracking-wider shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								Start from a pattern
							</h3>
							<PatternPicker
								theme={theme}
								disabled={chatBusy}
								onSelect={(pattern) => setPreviewPattern(pattern)}
							/>

							<div
								className="w-full border-t shrink-0"
								style={{ borderColor: theme.colors.border }}
							/>

							<CueAiChat
								theme={theme}
								chatMessages={chatMessages}
								chatInput={chatInput}
								onChatInputChange={setChatInput}
								chatBusy={chatBusy}
								chatEndRef={chatEndRef}
								onSend={handleChatSend}
								onKeyDown={handleChatKeyDown}
							/>
						</div>

						{/* Divider */}
						<div
							className="w-px self-stretch shrink-0 phone:w-full phone:h-px"
							style={{ backgroundColor: theme.colors.border }}
						/>

						{/* Right side: YAML editor (65%) */}
						<YamlTextEditor
							theme={theme}
							yamlContent={yamlContent}
							onYamlChange={handleYamlChange}
							readOnly={chatBusy}
							isValid={isValid}
							validationErrors={validationErrors}
							policyViolations={policyViolations}
							policyChecking={policyChecking}
							policyError={policyError}
							onRetryPolicyCheck={() => void runPolicyEvaluation(yamlContent)}
							onApplySafeFix={handleApplySafeFix}
							onFlexTier1={(v) => void handleFlexTier1(v)}
							onReviewViolation={(v) =>
								setPendingPolicyReview({ violations: [v], saveAfterGrant: false })
							}
						/>
					</div>
				)}
			</Modal>

			{/* Pattern preview modal */}
			{previewPattern && (
				<PatternPreviewModal
					pattern={previewPattern}
					theme={theme}
					onClose={() => setPreviewPattern(null)}
				/>
			)}

			{/* Discard / AI-busy confirmation modal (replaces native window.confirm) */}
			{confirmDialog && (
				<ConfirmModal
					theme={theme}
					title={confirmDialog.title}
					message={confirmDialog.message}
					confirmLabel={confirmDialog.confirmLabel}
					destructive
					onConfirm={() => {
						const action = confirmDialog.onConfirm;
						setConfirmDialog(null);
						action();
					}}
					onClose={() => setConfirmDialog(null)}
				/>
			)}

			{/* Consolidated Tier 2/3 policy consent modal on save or review */}
			{pendingPolicyReview &&
				(pendingPolicyReview.violations.some((v) => v.tier === 3) ? (
					<CuePolicyCriticalModal
						theme={theme}
						violations={pendingPolicyReview.violations}
						targetLabel={session?.name ?? projectRoot}
						context={{ projectRoot, sessionId: pendingModalSessionId }}
						onApplySaferAlternative={(v) => {
							handleApplySafeFix(v);
							setPendingPolicyReview(null);
						}}
						onGranted={() => {
							const shouldSave = pendingPolicyReview.saveAfterGrant;
							const reviewedSnapshot = pendingPolicyReview.yamlSnapshot;
							setPendingPolicyReview(null);
							if (shouldSave) {
								if (!reviewedSnapshot || yamlContentRef.current === reviewedSnapshot) {
									void executeWriteAndClose(reviewedSnapshot ?? yamlContentRef.current);
								}
							} else {
								void runPolicyEvaluation(yamlContentRef.current);
							}
						}}
						onClose={() => setPendingPolicyReview(null)}
					/>
				) : (
					<CuePolicyRiskModal
						theme={theme}
						violations={pendingPolicyReview.violations}
						targetLabel={session?.name ?? projectRoot}
						context={{ projectRoot, sessionId: pendingModalSessionId }}
						onApplySaferAlternative={(v) => {
							handleApplySafeFix(v);
							setPendingPolicyReview(null);
						}}
						onGranted={() => {
							const shouldSave = pendingPolicyReview.saveAfterGrant;
							const reviewedSnapshot = pendingPolicyReview.yamlSnapshot;
							setPendingPolicyReview(null);
							if (shouldSave) {
								if (!reviewedSnapshot || yamlContentRef.current === reviewedSnapshot) {
									void executeWriteAndClose(reviewedSnapshot ?? yamlContentRef.current);
								}
							} else {
								void runPolicyEvaluation(yamlContentRef.current);
							}
						}}
						onClose={() => setPendingPolicyReview(null)}
					/>
				))}
		</>
	);
}
