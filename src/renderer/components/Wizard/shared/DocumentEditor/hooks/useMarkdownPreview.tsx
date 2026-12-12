import { useMemo } from 'react';
import { MermaidRenderer } from '../../../../MermaidRenderer';
import type { Theme } from '../../../../../types';
import { useSettingsStore } from '../../../../../stores/settingsStore';
import { createMarkdownComponents, generateProseStyles } from '../../../../../utils/markdownConfig';
import { useMarkdownDataview } from '../../../../Markdown/useMarkdownDataview';
import { openUrl } from '../../../../../utils/openUrl';
import { MarkdownImage } from '../components/MarkdownImage';

interface UseMarkdownPreviewArgs {
	content: string;
	folderPath: string;
	proseClassPrefix: string;
	theme: Theme;
}

export function useMarkdownPreview({
	content,
	folderPath,
	proseClassPrefix,
	theme,
}: UseMarkdownPreviewArgs) {
	const dataview = useMarkdownDataview({ content });
	const dataviewSurface = dataview?.surface;
	const bionifyReadingMode = useSettingsStore((state) => state.bionifyReadingMode);

	const proseStyles = useMemo(
		() =>
			generateProseStyles({
				theme,
				coloredHeadings: true,
				compactSpacing: false,
				includeCheckboxStyles: true,
				scopeSelector: `.${proseClassPrefix}`,
			}),
		[theme, proseClassPrefix]
	);

	const imageRenderer = useMemo(() => {
		return function WizardImage({ src, alt }: { src?: string; alt?: string }) {
			return <MarkdownImage src={src} alt={alt} folderPath={folderPath} theme={theme} />;
		};
	}, [folderPath, theme]);

	const mermaidRenderer = useMemo(() => {
		return function Mermaid({ code }: { code: string }) {
			return <MermaidRenderer chart={code} theme={theme} />;
		};
	}, [theme]);

	const markdownComponents = useMemo(() => {
		const languageRenderers = { mermaid: mermaidRenderer };
		return createMarkdownComponents({
			theme,
			enableBionifyReadingMode: bionifyReadingMode,
			imageRenderer,
			customLanguageRenderers:
				dataviewSurface?.withDataviewLanguageRenderers(languageRenderers, true) ??
				languageRenderers,
			renderInlineCode: dataviewSurface?.dataviewInlineCodeRenderer(theme, true),
			onExternalLinkClick: (href, opts) => openUrl(href, opts),
		});
	}, [bionifyReadingMode, theme, imageRenderer, mermaidRenderer, dataviewSurface]);

	return {
		proseStyles,
		markdownComponents,
		dataview,
	};
}
