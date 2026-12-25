import { Check, X } from 'lucide-react';
import type { Theme } from '../../types';
import type { Block } from '../../../shared/blockSpec';
import { TYPE } from './tokens';
import { toText } from './toText';

/** A vertical run of steps, each marked done, active, failed, or still to do. */
export function Steps({
	block,
	theme,
}: {
	block: Extract<Block, { kind: 'steps' }>;
	theme: Theme;
}) {
	const items = (block.items ?? []).filter((item) => item?.title);
	if (items.length === 0) return null;
	const { success, accent, error, border, textMain, textDim } = theme.colors;
	return (
		<ol className="w-full">
			{items.map((item, i) => {
				const { status } = item;
				const color =
					status === 'done'
						? success
						: status === 'active'
							? accent
							: status === 'error'
								? error
								: border;
				return (
					<li
						key={i}
						className="flex gap-3"
						aria-current={status === 'active' ? 'step' : undefined}
					>
						<div className="flex flex-col items-center">
							<span
								className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
								style={{ border: `2px solid ${color}`, color }}
							>
								{status === 'done' && <Check className="w-3 h-3" strokeWidth={3} />}
								{status === 'error' && <X className="w-3 h-3" strokeWidth={3} />}
								{status === 'active' && (
									<span className="w-2 h-2 rounded-full" style={{ backgroundColor: color }} />
								)}
							</span>
							{i < items.length - 1 && (
								<span
									className="w-0.5 flex-1 my-1"
									style={{ backgroundColor: status === 'done' ? color : border }}
								/>
							)}
						</div>
						<div className={`min-w-0 ${i < items.length - 1 ? 'pb-4' : ''}`}>
							<div
								style={{ ...TYPE.value, lineHeight: '20px', color: status ? textMain : textDim }}
							>
								{toText(item.title)}
							</div>
							{item.text && (
								<div style={{ ...TYPE.label, fontWeight: 400, color: textDim }}>
									{toText(item.text)}
								</div>
							)}
						</div>
					</li>
				);
			})}
		</ol>
	);
}
