/**
 * The file list Fuzzy File Search works over, and how it ranks a query.
 *
 * Shared by the modal (`FileSearchModal`) and by `maestro-cli nav file` and the
 * voice Operator ("open the file read me dot md"), which open the first hit
 * without drawing the list. One ranking, so the file a voice opens is the row a
 * person would have found at the top.
 */

import { isPreviewableFile } from '../../shared/fileCategories';
import type { FileNode } from '../types/fileTree';
import { fuzzyMatchWithScore } from './search';

/** Flattened file item for the search list */
export interface FlatFileItem {
	name: string;
	fullPath: string;
	isFolder: boolean;
	depth: number;
}

/**
 * Recursively flatten the whole file tree down to previewable files.
 *
 * The search always spans the entire tree. It used to offer a second
 * "Visible Files" scope that mirrored which folders were expanded in the file
 * explorer, which meant the same query returned different results depending on
 * state the user could not see from inside this modal. Extension-based
 * category pills replaced it: they narrow the list by something the query
 * itself can be reasoned about.
 */
export function flattenPreviewableFiles(
	nodes: FileNode[],
	currentPath = '',
	depth = 0
): FlatFileItem[] {
	const result: FlatFileItem[] = [];

	for (const node of nodes) {
		const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;

		if (node.type === 'folder' && node.children) {
			result.push(...flattenPreviewableFiles(node.children, fullPath, depth + 1));
		} else if (node.type === 'file' && isPreviewableFile(node.name)) {
			// Only add files that can be previewed/opened
			result.push({
				name: node.name,
				fullPath,
				isFolder: false,
				depth,
			});
		}
	}

	return result;
}

/**
 * The files a query matches, best first: a fuzzy match on the name or on the
 * whole path, whichever scores higher. An empty query matches nothing here;
 * the modal draws its own alphabetical list for that.
 */
export function rankFilesByQuery(files: readonly FlatFileItem[], query: string): FlatFileItem[] {
	const search = query.trim();
	if (!search) return [];
	return files
		.map((file) => {
			const nameResult = fuzzyMatchWithScore(file.name, search);
			const pathResult = fuzzyMatchWithScore(file.fullPath, search);
			return {
				file,
				score: Math.max(nameResult.score, pathResult.score),
				matches: nameResult.matches || pathResult.matches,
			};
		})
		.filter((result) => result.matches)
		.sort((a, b) => b.score - a.score)
		.map((result) => result.file);
}
