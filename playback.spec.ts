import { describe, expect, it } from 'vitest';
import type { Auth, Item, MediaSource } from './api';
import { canDirectPlay, codecFamily, pickTier, planStream, qualityTiers } from './playback';

const auth: Auth = { userId: 'u', token: 'tok', deviceId: 'dev' };

function source(container: string, video: string, audio?: string, height = 1080): MediaSource {
	return {
		Id: 'ms1',
		Container: container,
		RunTimeTicks: 1_200_000_000,
		MediaStreams: [
			{ Type: 'Video', Codec: video, Index: 0, Height: height },
			...(audio ? [{ Type: 'Audio', Codec: audio, Index: 1 }] : []),
			{ Type: 'Subtitle', Codec: 'srt', Index: 2, Language: 'eng', DisplayTitle: 'English', IsTextSubtitleStream: true, IsExternal: true },
			{ Type: 'Subtitle', Codec: 'pgssub', Index: 3, IsTextSubtitleStream: false }
		]
	};
}

const movie: Item = { Id: '42', Name: 'A Film', Type: 'Movie', RunTimeTicks: 1_200_000_000 };

describe('codecs', () => {
	it('maps Emby codec names to families', () => {
		expect(codecFamily('h264')).toBe('h264');
		expect(codecFamily('HEVC')).toBe('hevc');
		expect(codecFamily('mpeg2video')).toBeUndefined();
	});
});

describe('direct play', () => {
	it('plays h264/aac mp4 as is', () => {
		expect(canDirectPlay(source('mp4', 'h264', 'aac'))).toBe(true);
		expect(canDirectPlay(source('mov,mp4,m4a,3gp,3g2,mj2', 'h264', 'aac'), ['h264'])).toBe(true);
	});
	it('transcodes what a browser cannot play', () => {
		expect(canDirectPlay(source('mkv', 'h264', 'aac'))).toBe(false);
		expect(canDirectPlay(source('mp4', 'h264', 'ac3'))).toBe(false);
		expect(canDirectPlay(source('avi', 'mpeg4', 'mp3'))).toBe(false);
	});
	it('follows the viewer codec preference', () => {
		expect(canDirectPlay(source('mp4', 'hevc', 'aac'))).toBe(false);
		expect(canDirectPlay(source('mp4', 'hevc', 'aac'), ['hevc', 'h264'])).toBe(true);
		expect(canDirectPlay(source('webm', 'vp9', 'opus'), ['vp9'])).toBe(true);
		expect(canDirectPlay(source('webm', 'vp9', 'opus'), ['h264'])).toBe(false);
	});
	it('transcodes when the default audio track is not the first one', () => {
		const multi = source('mp4', 'h264', 'aac');
		multi.MediaStreams!.push({ Type: 'Audio', Codec: 'aac', Index: 4 });
		multi.DefaultAudioStreamIndex = 4;
		expect(canDirectPlay(multi)).toBe(false);
	});
});

describe('quality tiers', () => {
	it('offers the source height and the usual ones below it', () => {
		expect(qualityTiers(1080)).toEqual([1080, 720, 480, 360]);
		expect(qualityTiers(2160)).toEqual([2160, 1440, 1080, 720, 480, 360]);
		expect(qualityTiers(1036)).toEqual([1036, 720, 480, 360]);
	});
	it('picks the largest tier under the cap', () => {
		expect(pickTier([1080, 720, 480], undefined)).toBe(1080);
		expect(pickTier([1080, 720, 480], 900)).toBe(720);
		expect(pickTier([1080, 720, 480], 100)).toBe(480);
	});
});

describe('planStream', () => {
	it('hands the file itself to the player when it can play it', () => {
		const { stream, transcoding } = planStream(movie, source('mp4', 'h264', 'aac'), auth, { playSessionId: 'p' });
		expect(transcoding).toBe(false);
		expect(stream.videoContainer).toBe('mp4');
		expect(stream.videoUrl).toContain('/emby/Videos/42/stream.mp4?Static=true');
		expect(stream.videoUrl).toContain('api_key=tok');
		expect(stream.duration).toBe(120);
		expect(stream.qualities).toEqual([1080, 720, 480, 360]);
		expect(stream.subtitleTracks).toEqual([
			expect.objectContaining({ language: 'eng', label: 'English', format: 'vtt' })
		]);
		expect(stream.subtitleTracks![0]!.url).toContain('/Videos/42/ms1/Subtitles/2/Stream.vtt');
	});
	it('asks the server for HLS when it cannot', () => {
		const { stream, transcoding } = planStream(movie, source('mkv', 'hevc', 'ac3'), auth, { playSessionId: 'p' });
		expect(transcoding).toBe(true);
		expect(stream.videoContainer).toBe('hls');
		const url = new URL(stream.videoUrl);
		expect(url.pathname).toBe('/emby/Videos/42/master.m3u8');
		expect(url.searchParams.get('VideoCodec')).toBe('h264');
		expect(url.searchParams.get('PlaySessionId')).toBe('p');
		expect(url.searchParams.get('MaxHeight')).toBeNull();
	});
	it('transcodes a lower tier down to its height', () => {
		const { stream } = planStream(movie, source('mp4', 'h264', 'aac'), auth, { playSessionId: 'p', maxHeight: 720 });
		expect(stream.videoContainer).toBe('hls');
		expect(new URL(stream.videoUrl).searchParams.get('MaxHeight')).toBe('720');
	});
	it('titles an episode with its show and number', () => {
		const episode: Item = { Id: '7', Name: 'Pilot', Type: 'Episode', SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: 2 };
		const { stream } = planStream(episode, source('mp4', 'h264', 'aac'), auth, { playSessionId: 'p' });
		expect(stream.title).toBe('Show · S1:E2 Pilot');
	});
});
