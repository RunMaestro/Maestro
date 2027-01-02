import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { type KnownAuthDirs } from '../../../shared/authPaths';
import { getHomeDir, getHomeDirAsync } from '../../utils/homeDir';

const CUSTOM_AUTH_PATH_OPTION = '__custom__';

export interface AuthPathValueInputProps {
	envVarKey: string;
	value: string;
	knownAuthDirs: KnownAuthDirs;
	onChange: (value: string) => void;
	onBlur?: () => void;
	className: string;
	containerClassName: string;
	style: CSSProperties;
}

export function AuthPathValueInput({
	envVarKey,
	value,
	knownAuthDirs,
	onChange,
	onBlur,
	className,
	containerClassName,
	style,
}: AuthPathValueInputProps) {
	const knownPaths =
		envVarKey === 'CLAUDE_CONFIG_DIR'
			? knownAuthDirs.claudeConfigDirs
			: envVarKey === 'CODEX_HOME'
				? knownAuthDirs.codexHomes
				: envVarKey === 'GROK_HOME'
					? knownAuthDirs.grokHomes
					: [];
	const hasKnownValue = knownPaths.includes(value);
	const [showCustomInput, setShowCustomInput] = useState(() => !hasKnownValue);
	const [homeDir, setHomeDir] = useState(getHomeDir);

	useEffect(() => {
		setShowCustomInput(!hasKnownValue);
	}, [hasKnownValue]);

	useEffect(() => {
		if (homeDir) return;
		const homeDirPromise = getHomeDirAsync();
		if (!homeDirPromise) return;

		let cancelled = false;
		void homeDirPromise.then((dir) => {
			if (!cancelled) setHomeDir(dir);
		});
		return () => {
			cancelled = true;
		};
	}, [homeDir]);

	const valueInput = (extraClassName: string) => (
		<input
			type="text"
			value={value}
			onChange={(event) => onChange(event.target.value)}
			onBlur={onBlur}
			onClick={(event) => event.stopPropagation()}
			placeholder="value"
			className={`${className} ${extraClassName}`}
			style={style}
		/>
	);

	// Both branches sit in the same container, so a row with a path picker and a
	// row without one give the value column the same width, and the Custom path
	// input shares the picker's line instead of stacking under it: every row stays
	// one line tall and its key, `=` and buttons line up with the rows around it.
	if (knownPaths.length === 0) {
		return <div className={containerClassName}>{valueInput('w-full')}</div>;
	}

	const normalizedHomeDir = homeDir?.replace(/[\\/]+$/, '');

	return (
		<div className={`${containerClassName} flex gap-2`}>
			<select
				aria-label={`Known ${envVarKey} paths`}
				value={showCustomInput ? CUSTOM_AUTH_PATH_OPTION : value}
				onChange={(event) => {
					if (event.target.value === CUSTOM_AUTH_PATH_OPTION) {
						setShowCustomInput(true);
						return;
					}
					setShowCustomInput(false);
					onChange(event.target.value);
				}}
				onBlur={onBlur}
				onClick={(event) => event.stopPropagation()}
				className={`${className} ${showCustomInput ? 'w-28 shrink-0' : 'w-full'}`}
				style={style}
			>
				{knownPaths.map((path) => {
					const displayPath =
						normalizedHomeDir &&
						(path === normalizedHomeDir ||
							path.startsWith(`${normalizedHomeDir}/`) ||
							path.startsWith(`${normalizedHomeDir}\\`))
							? `~${path.slice(normalizedHomeDir.length)}`
							: path;
					return (
						<option key={path} value={path}>
							{displayPath}
						</option>
					);
				})}
				<option value={CUSTOM_AUTH_PATH_OPTION}>Custom…</option>
			</select>
			{showCustomInput && valueInput('flex-1 min-w-0')}
		</div>
	);
}
