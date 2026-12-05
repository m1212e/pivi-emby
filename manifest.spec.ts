import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { appManifestSchema } from '@pivi/sdk/manifest';
import { audioCodec, videoCodec } from './api';
import { SERVER } from './config';

// The manifest ships as an image label and the host refuses an image whose label
// doesn't validate, so a typo here is an uninstallable app.
describe('the Emby app manifest', () => {
	const manifest = appManifestSchema.parse(
		JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
	);

	it('validates against the schema the host uses', () => {
		expect(manifest.id).toBe('emby');
	});

	it('declares what the app actually does', () => {
		expect(manifest.features).toEqual(
			expect.arrayContaining(['dashboard', 'screen', 'playback'])
		);
		expect(manifest.entryScreenId).toBe('browse');
	});

	it('allows the configured server', () => {
		// The sandbox only reaches the hosts the manifest allows, so the
		// configured origin has to be in the list.
		const host = new URL(SERVER).hostname;
		expect(
			manifest.network!.domains.some((domain) =>
				domain.startsWith('*.')
					? host === domain.slice(2) || host.endsWith(domain.slice(1))
					: host === domain
			)
		).toBe(true);
	});
});

describe('codec names', () => {
	it('maps Emby codecs to the player’s', () => {
		expect(videoCodec('h264')).toBe('avc1');
		expect(videoCodec('hevc')).toBe('hevc');
		expect(audioCodec('aac')).toBe('mp4a');
	});
});
