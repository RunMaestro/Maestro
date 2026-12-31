import React from 'react';
import type { Theme } from '../../../types';
import { getConfidenceColor } from '../services/wizardPrompts';
import { formatAgentName } from './wizardHelpers';
import { WizardMarkdown } from './WizardMarkdown';
import { formatTimestamp } from '../../../../shared/formatters';
import { displayImageSrc } from '../../../utils/sessionImageSrc';
import type { PromptAttachment } from '../../../utils/promptAttachments';
import { SentAttachmentList } from '../screens/ConversationScreen/components/AttachmentStrip';

export interface WizardMessageBubbleMessage {
	id: string;
	role: 'user' | 'assistant' | 'system';
	content: string;
	timestamp: number;
	/** Parsed confidence from assistant responses */
	confidence?: number;
	/** Parsed ready flag from assistant responses */
	ready?: boolean;
	/** Optional base64-encoded image data URLs attached to this message */
	images?: string[];
	/** Files the user attached to this message, listed under it once sent */
	attachments?: PromptAttachment[];
}

export interface WizardMessageBubbleProps {
	/** The message to display */
	message: WizardMessageBubbleMessage;
	/** Theme for styling */
	theme: Theme;
	/** Agent name for assistant messages */
	agentName?: string;
	/** Provider name (e.g., "Claude", "OpenCode") for assistant messages */
	providerName?: string;
	/** Callback to open the lightbox for an image */
	setLightboxImage?: (
		image: string | null,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
}

export const WizardMessageBubble = React.memo(function WizardMessageBubble({
	message,
	theme,
	agentName = 'Agent',
	providerName,
	setLightboxImage,
}: WizardMessageBubbleProps): JSX.Element {
	const isUser = message.role === 'user';
	const isSystem = message.role === 'system';

	return (
		<div
			className={`flex ${isUser ? 'justify-end' : 'justify-start'} mb-4`}
			data-testid={`wizard-message-bubble-${message.role}`}
		>
			<div
				className={`max-w-[80%] phone:max-w-[92%] rounded-lg px-4 py-3 ${
					isUser ? 'rounded-br-none' : 'rounded-bl-none'
				}`}
				style={{
					backgroundColor: isUser
						? theme.colors.accent
						: isSystem
							? `${theme.colors.warning}20`
							: theme.colors.bgActivity,
					color: isUser ? theme.colors.accentForeground : theme.colors.textMain,
				}}
			>
				{!isUser && (
					<div
						className="text-xs font-medium mb-2 flex items-center justify-between"
						style={{ color: isSystem ? theme.colors.warning : theme.colors.accent }}
					>
						<div className="flex items-center gap-2">
							<span data-testid="message-sender">
								{isSystem ? '🎼 System' : formatAgentName(agentName)}
							</span>
							{message.confidence !== undefined && (
								<span
									className="text-xs px-1.5 py-0.5 rounded"
									style={{
										backgroundColor: `${getConfidenceColor(message.confidence)}20`,
										color: getConfidenceColor(message.confidence),
									}}
									data-testid="confidence-badge"
								>
									{message.confidence}% confident
								</span>
							)}
						</div>
						{providerName && !isSystem && (
							<span
								className="truncate min-w-0 max-w-full text-xs px-2 py-0.5 rounded-full"
								title={providerName}
								style={{
									backgroundColor: `${theme.colors.accent}15`,
									color: theme.colors.accent,
									border: `1px solid ${theme.colors.accent}30`,
								}}
								data-testid="provider-badge"
							>
								{providerName}
							</span>
						)}
					</div>
				)}

				<div className="text-sm break-words wizard-markdown" data-testid="message-content">
					{isUser ? (
						<span className="whitespace-pre-wrap">{message.content}</span>
					) : (
						<WizardMarkdown theme={theme} content={message.content} />
					)}
				</div>

				{message.images && message.images.length > 0 && (
					<div
						className="flex gap-2 mt-2 overflow-x-auto scrollbar-thin"
						style={{ overscrollBehavior: 'contain' }}
						data-testid="message-images"
					>
						{message.images.map((img, imgIdx) => (
							<img
								key={imgIdx}
								src={displayImageSrc(img)}
								alt={`Attached image ${imgIdx + 1}`}
								className="h-20 rounded border cursor-zoom-in shrink-0"
								style={{
									objectFit: 'contain',
									maxWidth: '200px',
									borderColor: isUser ? `${theme.colors.accentForeground}30` : theme.colors.border,
								}}
								onClick={() => setLightboxImage?.(img, message.images, 'history')}
							/>
						))}
					</div>
				)}

				{message.attachments && message.attachments.length > 0 && (
					<SentAttachmentList
						attachments={message.attachments}
						color={isUser ? theme.colors.accentForeground : theme.colors.textDim}
					/>
				)}

				<div
					className="text-xs mt-1 text-right opacity-60"
					style={{
						color: isUser ? theme.colors.accentForeground : theme.colors.textDim,
					}}
					data-testid="message-timestamp"
				>
					{formatTimestamp(message.timestamp, 'time')}
				</div>
			</div>
		</div>
	);
});
