// How an item plays: the file as it is when the TV's browser can play it,
// otherwise an HLS stream the server transcodes (or only remuxes, when the
// codecs fit and just the container doesn't). Pure decisions, the URLs come
// from api.ts.
import type { ResolvedStream, VideoCodec } from '@pivi/sdk/protocol';
import {
	hlsUrl,
	streamUrl,
	subtitleUrl,
	type Auth,
	type Item,
	type MediaSource,
	type MediaStream
} from './api';

/** Heights offered below the source's own, each a transcode. */
const LOWER_TIERS = [2160, 1440, 1080, 720, 480, 360];

/** Emby's codec names to pivi's codec families. */
export function codecFamily(codec: string | undefined): VideoCodec | undefined {
	switch (codec?.toLowerCase()) {
		case 'h264':
		case 'avc':
		case 'avc1':
			return 'h264';
		case 'hevc':
		case 'h265':
			return 'hevc';
		case 'vp9':
			return 'vp9';
		case 'av1':
			return 'av1';
		default:
			return undefined;
	}
}

/** The codec strings the host's player expects (MSE style names). */
function playerVideoCodec(family: VideoCodec | undefined): string {
	switch (family) {
		case 'hevc':
			return 'hvc1';
		case 'vp9':
			return 'vp9';
		case 'av1':
			return 'av01';
		default:
			return 'avc1';
	}
}

function playerAudioCodec(codec: string | undefined): string | undefined {
	if (!codec) return undefined;
	return codec.toLowerCase() === 'aac' ? 'mp4a' : codec.toLowerCase();
}

// What a browser plays from a plain URL, by container.
const MP4_CONTAINERS = new Set(['mp4', 'm4v', 'mov']);
const MP4_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac']);
const WEBM_VIDEO = new Set<VideoCodec>(['vp9', 'av1']);
const WEBM_AUDIO = new Set(['opus', 'vorbis']);

export function videoStream(source: MediaSource): MediaStream | undefined {
	return source.MediaStreams?.find((stream) => stream.Type === 'Video');
}

export function audioStream(source: MediaSource): MediaStream | undefined {
	const audio = source.MediaStreams?.filter((stream) => stream.Type === 'Audio') ?? [];
	return (
		audio.find((stream) => stream.Index === source.DefaultAudioStreamIndex) ??
		audio.find((stream) => stream.IsDefault) ??
		audio[0]
	);
}

/**
 * Whether the TV can play the file itself. The first audio track is what a
 * browser plays, so it has to be the one the server would pick too.
 * `codecs` is the viewer's preference: a codec missing from it is one the
 * device doesn't decode well, so that file is transcoded instead.
 */
export function canDirectPlay(source: MediaSource, codecs?: readonly VideoCodec[]): boolean {
	const container = (source.Container ?? '').toLowerCase().split(',');
	const video = videoStream(source);
	const family = codecFamily(video?.Codec);
	if (!family) return false;
	const accepted = codecs?.length ? codecs : ['h264'];
	if (!accepted.includes(family)) return false;
	const audioTracks = source.MediaStreams?.filter((stream) => stream.Type === 'Audio') ?? [];
	const audio = audioTracks[0];
	if (audio && audioStream(source)?.Index !== audio.Index) return false;
	const audioCodec = audio?.Codec?.toLowerCase();
	if (container.some((name) => MP4_CONTAINERS.has(name))) {
		return family !== 'vp9' && (!audioCodec || MP4_AUDIO.has(audioCodec));
	}
	if (container.includes('webm')) {
		return WEBM_VIDEO.has(family) && (!audioCodec || WEBM_AUDIO.has(audioCodec));
	}
	return false;
}

/** The heights the player offers: the source's own and the usual ones below it. */
export function qualityTiers(sourceHeight: number | undefined): number[] {
	if (!sourceHeight) return [1080, 720, 480];
	return [sourceHeight, ...LOWER_TIERS.filter((height) => height < sourceHeight * 0.9)];
}

/** The tier for the player's cap: the largest at most `maxHeight`, else the smallest. */
export function pickTier(tiers: number[], maxHeight: number | undefined): number {
	if (!maxHeight) return tiers[0]!;
	return tiers.find((height) => height <= maxHeight) ?? tiers[tiers.length - 1]!;
}

export function subtitleTracks(
	itemId: string,
	source: MediaSource,
	auth: Auth
): NonNullable<ResolvedStream['subtitleTracks']> {
	return (source.MediaStreams ?? [])
		.filter((stream) => stream.Type === 'Subtitle' && stream.IsTextSubtitleStream)
		.map((stream) => ({
			language: stream.Language || 'und',
			label: stream.DisplayTitle || stream.Title || stream.Language || `Track ${stream.Index}`,
			kind: 'caption' as const,
			url: subtitleUrl(itemId, source, stream.Index, auth),
			format: 'vtt' as const
		}));
}

export function displayTitle(entry: Item): string {
	if (entry.Type !== 'Episode') return entry.Name;
	const code =
		entry.ParentIndexNumber !== undefined && entry.IndexNumber !== undefined
			? `S${entry.ParentIndexNumber}:E${entry.IndexNumber} `
			: '';
	return entry.SeriesName ? `${entry.SeriesName} · ${code}${entry.Name}` : `${code}${entry.Name}`;
}

export type PlanOptions = {
	maxHeight?: number;
	codecs?: readonly VideoCodec[];
	playSessionId: string;
};

/** The stream for one tier, and whether the server transcodes it. */
export function planStream(
	entry: Item,
	source: MediaSource,
	auth: Auth,
	options: PlanOptions
): { stream: ResolvedStream; transcoding: boolean } {
	const video = videoStream(source);
	const tiers = qualityTiers(video?.Height);
	const tier = pickTier(tiers, options.maxHeight);
	const original = tier === tiers[0];
	const ticks = source.RunTimeTicks ?? entry.RunTimeTicks ?? 0;
	const common = {
		title: displayTitle(entry),
		duration: Math.round(ticks / 10_000_000),
		qualities: tiers,
		subtitleTracks: subtitleTracks(entry.Id, source, auth)
	};
	if (original && canDirectPlay(source, options.codecs)) {
		const family = codecFamily(video?.Codec);
		const container = (source.Container ?? '').toLowerCase().includes('webm') ? 'webm' : 'mp4';
		return {
			transcoding: false,
			stream: {
				...common,
				videoUrl: streamUrl(entry.Id, source, auth),
				videoContainer: container,
				vcodec: playerVideoCodec(family),
				acodec: playerAudioCodec(source.MediaStreams?.find((s) => s.Type === 'Audio')?.Codec)
			}
		};
	}
	return {
		transcoding: true,
		stream: {
			...common,
			videoUrl: hlsUrl(entry.Id, source, auth, {
				maxHeight: original ? undefined : tier,
				playSessionId: options.playSessionId,
				audioStreamIndex: audioStream(source)?.Index
			}),
			videoContainer: 'hls',
			vcodec: 'avc1',
			acodec: 'mp4a'
		}
	};
}
