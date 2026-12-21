import { FileText, Image as ImageIcon, Link2 } from 'lucide-react';
import type { Theme } from '../../../../../types';
import type {
	PromptAttachment,
	StagedPromptAttachment,
} from '../../../../../utils/promptAttachments';
import { formatSize } from '../../../../../../shared/formatters';
import { RemoveBadgeButton } from '../../../../ui/RemoveBadgeButton';

function attachmentHint(attachment: PromptAttachment): string {
	switch (attachment.kind) {
		case 'text':
			return 'Sent inline with the message';
		case 'path':
			return `The agent reads it from ${attachment.path}`;
		case 'image':
			return 'Sent to the provider as an image';
	}
}

function AttachmentIcon({ attachment }: { attachment: PromptAttachment }): JSX.Element {
	if (attachment.kind === 'image') return <ImageIcon className="w-3.5 h-3.5 shrink-0" />;
	if (attachment.kind === 'path') return <Link2 className="w-3.5 h-3.5 shrink-0" />;
	return <FileText className="w-3.5 h-3.5 shrink-0" />;
}

/**
 * Files staged in the wizard composer, each with a way to take it off before
 * the message goes. Images show a thumbnail; everything else a named chip that
 * says, on hover, how the file reaches the model.
 */
export function StagedAttachmentStrip({
	theme,
	attachments,
	onRemove,
}: {
	theme: Theme;
	attachments: StagedPromptAttachment[];
	onRemove: (id: string) => void;
}): JSX.Element | null {
	if (attachments.length === 0) return null;
	return (
		<div className="flex flex-wrap gap-2 mb-3" data-testid="wizard-staged-attachments">
			{attachments.map((attachment) =>
				attachment.kind === 'image' && attachment.dataUrl ? (
					<div key={attachment.id} className="relative shrink-0" title={attachment.name}>
						<img
							src={attachment.dataUrl}
							alt={attachment.name}
							className="h-12 rounded border block"
							style={{ borderColor: theme.colors.border, objectFit: 'contain', maxWidth: 120 }}
						/>
						<RemoveBadgeButton
							label={`Remove ${attachment.name}`}
							onRemove={() => onRemove(attachment.id)}
							className="absolute -top-1.5 -right-1.5"
						/>
					</div>
				) : (
					<div
						key={attachment.id}
						className="flex items-center gap-1.5 pl-2 pr-1 py-1 rounded text-xs max-w-[260px]"
						style={{
							backgroundColor: theme.colors.bgActivity,
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
						title={attachmentHint(attachment)}
					>
						<AttachmentIcon attachment={attachment} />
						<span className="truncate">{attachment.name}</span>
						<span className="shrink-0" style={{ color: theme.colors.textDim }}>
							{formatSize(attachment.size)}
						</span>
						<RemoveBadgeButton
							label={`Remove ${attachment.name}`}
							onRemove={() => onRemove(attachment.id)}
							className="shrink-0 ml-0.5"
						/>
					</div>
				)
			)}
		</div>
	);
}

/** The files a sent message carried, named under its text. */
export function SentAttachmentList({
	attachments,
	color,
}: {
	attachments: PromptAttachment[];
	color: string;
}): JSX.Element {
	return (
		<div className="flex flex-wrap gap-1.5 mt-2" data-testid="wizard-message-attachments">
			{attachments.map((attachment, index) => (
				<span
					key={`${attachment.kind}:${attachment.name}:${index}`}
					className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded"
					style={{ color, border: `1px solid ${color}55` }}
					title={attachmentHint(attachment)}
				>
					<AttachmentIcon attachment={attachment} />
					<span className="truncate max-w-[220px]">{attachment.name}</span>
				</span>
			))}
		</div>
	);
}
