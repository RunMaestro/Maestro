import { formatSize } from '../../../shared/formatters';

/** Shown where a figure is not known: an SSH process, or the first CPU sample. */
export const NO_FIGURE = '-';

export function formatCpu(percent: number | undefined): string {
	return percent === undefined ? NO_FIGURE : `${percent.toFixed(1)}%`;
}

export function formatMemory(bytes: number | undefined): string {
	return bytes === undefined ? NO_FIGURE : formatSize(bytes);
}
