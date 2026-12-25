import { describe, expect, it } from 'vitest';

import { summarizeInstallPaths } from '../../../../../renderer/components/Settings/tabs/LocalModelsTab/installPathSummary';

describe('summarizeInstallPaths', () => {
	it('shows the file itself for a one-file model', () => {
		expect(summarizeInstallPaths(['/models/qwen/model.gguf'])).toEqual({
			location: '/models/qwen/model.gguf',
			fileCount: 1,
		});
	});

	it('shows the folder every file of a multi-file model is under', () => {
		expect(
			summarizeInstallPaths([
				'/models/bge-small/onnx/model_quantized.onnx',
				'/models/bge-small/tokenizer.json',
				'/models/bge-small/config.json',
			])
		).toEqual({ location: '/models/bge-small', fileCount: 3 });
	});

	it('compares whole segments, so a shared name prefix is not a shared folder', () => {
		expect(
			summarizeInstallPaths(['/models/bge-small/a.onnx', '/models/bge-small-v2/b.onnx'])
		).toEqual({ location: '/models', fileCount: 2 });
	});

	it('keeps the separator of a Windows path', () => {
		expect(
			summarizeInstallPaths([
				'C:\\Users\\me\\models\\guard\\onnx\\model.onnx',
				'C:\\Users\\me\\models\\guard\\tokenizer.json',
			])
		).toEqual({ location: 'C:\\Users\\me\\models\\guard', fileCount: 2 });
	});

	it('gives no summary when there is no file, or no folder the files share', () => {
		expect(summarizeInstallPaths([])).toBeNull();
		expect(summarizeInstallPaths(['/a/model.onnx', '/b/tokenizer.json'])).toBeNull();
		expect(summarizeInstallPaths(['C:\\a\\model.onnx', 'D:\\a\\tokenizer.json'])).toBeNull();
	});
});
