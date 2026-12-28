import type { Theme } from '../../../types';
import { TaskCountBadge } from './TaskCountBadge';
import { CheckboxMark } from '../../ui/Checkbox';

interface DocumentSelectorFlatListProps {
	theme: Theme;
	allDocuments: string[];
	selectedDocs: Set<string>;
	taskCounts: Record<string, number>;
	loadingTaskCounts: boolean;
	onToggleDoc: (filename: string) => void;
}

export function DocumentSelectorFlatList({
	theme,
	allDocuments,
	selectedDocs,
	taskCounts,
	loadingTaskCounts,
	onToggleDoc,
}: DocumentSelectorFlatListProps) {
	return (
		<div className="space-y-1">
			{allDocuments.map((filename) => {
				const isSelected = selectedDocs.has(filename);
				const docTaskCount = taskCounts[filename] ?? 0;

				return (
					<button
						type="button"
						key={filename}
						onClick={() => onToggleDoc(filename)}
						className={`w-full flex items-center gap-3 px-3 py-2 rounded transition-colors ${
							isSelected ? 'bg-white/10' : 'hover:bg-white/5'
						}`}
					>
						<CheckboxMark theme={theme} checked={isSelected} />

						<span
							className="flex-1 text-sm text-left truncate"
							style={{ color: theme.colors.textMain }}
						>
							{filename}.md
						</span>

						<TaskCountBadge
							theme={theme}
							count={docTaskCount}
							loading={loadingTaskCounts}
							zeroTone="dim"
						/>
					</button>
				);
			})}
		</div>
	);
}
