/**
 * The film's artwork, typeface and sound. This module is only reached through
 * the lazily loaded player, so nothing here is fetched until the film is opened.
 */
import fifth from '../../../assets/season/fifth.mp3';
import billing from '../../../assets/season/maestro-billing-900.woff2';
import valance from '../../../assets/theatre/valance.webp';
import { FILM_DISPLAY_FAMILY, type FilmImages } from './filmEngine';

export const SCORE_URL: string = fifth;

const ART = import.meta.glob<string>('../../../assets/season/*.webp', {
	eager: true,
	import: 'default',
	query: '?url',
});

const artName = (path: string) => path.slice(path.lastIndexOf('/') + 1, -'.webp'.length);

async function loadBitmap(url: string): Promise<ImageBitmap> {
	const element = new Image();
	element.src = url;
	await element.decode();
	// A bitmap stays decoded. An <img> may be dropped and decoded again mid-scene.
	return createImageBitmap(element);
}

async function loadTypeface(): Promise<void> {
	if ([...document.fonts].some((face) => face.family.includes(FILM_DISPLAY_FAMILY))) return;
	const face = new FontFace(FILM_DISPLAY_FAMILY, `url(${JSON.stringify(billing)})`, {
		weight: '900',
	});
	document.fonts.add(await face.load());
}

export interface FilmArt {
	images: FilmImages;
	/** Free the decoded artwork. */
	release: () => void;
}

export async function loadFilmArt(): Promise<FilmArt> {
	const entries = [
		...Object.entries(ART).map(([path, url]) => [artName(path), url] as const),
		['valance', valance] as const,
	];
	const loaded = await Promise.all([
		loadTypeface(),
		// The app's own faces, which canvas text does not wait for by itself.
		document.fonts.load('700 100px "JetBrains Mono"'),
		document.fonts.load('400 48px Inter'),
		document.fonts.load('700 48px Inter'),
		Promise.all(entries.map(async ([name, url]) => [name, await loadBitmap(url)] as const)),
	]);
	const bitmaps = loaded[4];
	return {
		images: Object.fromEntries(bitmaps),
		release: () => bitmaps.forEach(([, bitmap]) => bitmap.close()),
	};
}
