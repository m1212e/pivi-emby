import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isWatched, ProgressStore, resumePosition } from './progress';

const saved = process.env.PIVI_STORAGE_DIR;
afterEach(() => {
	if (saved === undefined) delete process.env.PIVI_STORAGE_DIR;
	else process.env.PIVI_STORAGE_DIR = saved;
});

describe('resumePosition', () => {
	it('skips barely started and finished videos', () => {
		expect(resumePosition(undefined, 600)).toBeUndefined();
		expect(resumePosition(10, 600)).toBeUndefined();
		expect(resumePosition(590, 600)).toBeUndefined();
		expect(resumePosition(3000, 3600)).toBe(3000);
		expect(resumePosition(120.7, 0)).toBe(120);
		expect(isWatched(5380, 5400)).toBe(true);
	});
});

describe('ProgressStore', () => {
	it('keeps positions in storage across instances', async () => {
		process.env.PIVI_STORAGE_DIR = mkdtempSync(join(tmpdir(), 'progress-'));
		const store = new ProgressStore('progress.json');
		await store.record({ sessionId: 'a', position: 300, duration: 1200, state: 'paused' });
		await store.record({ sessionId: 'b', position: 1190, duration: 1200, state: 'ended' });
		const again = new ProgressStore('progress.json');
		expect(await again.startPosition('a')).toBe(300);
		expect(await again.startPosition('b')).toBeUndefined();
	});
	it('keeps only the newest entries', async () => {
		const store = new ProgressStore(undefined, 2);
		for (const id of ['300', '20', '1']) {
			await store.set(id, { position: 60, duration: 600, watched: false });
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
		expect((await store.recent()).map(([id]) => id)).toEqual(['1', '20']);
	});
});
