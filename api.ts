// The Emby HTTP API (the documented one, see dev.emby.media): libraries,
// items, shows, the streams of an item and playback reports. Nothing here
// knows about pivi's protocol, so it can be tested on its own. Emby answers in
// PascalCase, the types below are its wire format, read as is.
import { SERVER } from './config';

/** The server refused or failed a request. `status` is the HTTP status. */
export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
	}
}

const VERSION = '0.2.0';
const BASE = `${SERVER.replace(/\/+$/, '')}/emby`;

/** Who is calling, Emby lists it under the server's devices. */
export function authHeader(deviceId: string): string {
	return `MediaBrowser Client="pivi", Device="pivi", DeviceId="${deviceId}", Version="${VERSION}"`;
}

export type UserData = {
	Played?: boolean;
	PlayedPercentage?: number;
	PlaybackPositionTicks?: number;
	UnplayedItemCount?: number;
	IsFavorite?: boolean;
};

export type MediaStream = {
	Type: 'Video' | 'Audio' | 'Subtitle' | string;
	Codec?: string;
	Index: number;
	Height?: number;
	Width?: number;
	Language?: string;
	DisplayTitle?: string;
	Title?: string;
	IsExternal?: boolean;
	IsTextSubtitleStream?: boolean;
	IsDefault?: boolean;
	IsForced?: boolean;
};

export type MediaSource = {
	Id: string;
	Container?: string;
	RunTimeTicks?: number;
	MediaStreams?: MediaStream[];
	DefaultAudioStreamIndex?: number;
};

export type Item = {
	Id: string;
	Name: string;
	Type: string;
	CollectionType?: string;
	IsFolder?: boolean;
	Overview?: string;
	ProductionYear?: number;
	PremiereDate?: string;
	OfficialRating?: string;
	CommunityRating?: number;
	Genres?: string[];
	// 100 ns units, Emby's RunTimeTicks.
	RunTimeTicks?: number;
	SeriesId?: string;
	SeriesName?: string;
	SeasonId?: string;
	SeasonName?: string;
	ParentIndexNumber?: number;
	IndexNumber?: number;
	ChildCount?: number;
	ImageTags?: Record<string, string>;
	BackdropImageTags?: string[];
	SeriesPrimaryImageTag?: string;
	ParentThumbItemId?: string;
	ParentThumbImageTag?: string;
	ParentBackdropItemId?: string;
	ParentBackdropImageTags?: string[];
	UserData?: UserData;
	MediaSources?: MediaSource[];
};

type ItemList = { Items?: Item[]; TotalRecordCount?: number };

export type Page = { items: Item[]; total: number };

/** Everything a card or a detail page shows, asked for on every list. */
const FIELDS = [
	'Overview',
	'ProductionYear',
	'PremiereDate',
	'OfficialRating',
	'CommunityRating',
	'Genres',
	'ChildCount',
	'BasicSyncInfo',
	'PrimaryImageAspectRatio'
].join(',');

export type Auth = { userId: string; token: string; deviceId: string };

async function request(
	path: string,
	init: { method?: string; params?: Record<string, string>; body?: unknown; auth?: Auth; deviceId?: string; timeout?: number }
): Promise<Response> {
	const query = new URLSearchParams(init.params ?? {}).toString();
	const deviceId = init.auth?.deviceId ?? init.deviceId ?? 'pivi';
	const response = await fetch(`${BASE}${path}${query ? `?${query}` : ''}`, {
		method: init.method ?? 'GET',
		headers: {
			'X-Emby-Authorization': authHeader(deviceId),
			accept: 'application/json',
			...(init.auth ? { 'X-Emby-Token': init.auth.token } : {}),
			...(init.body !== undefined ? { 'content-type': 'application/json' } : {})
		},
		body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
		signal: AbortSignal.timeout(init.timeout ?? 15_000)
	});
	if (!response.ok) {
		throw new ApiError(`Emby answered ${response.status} for ${path}`, response.status);
	}
	return response;
}

async function get<T>(path: string, auth: Auth, params: Record<string, string> = {}): Promise<T> {
	return (await (await request(path, { auth, params })).json()) as T;
}

async function post(path: string, auth: Auth, body?: unknown): Promise<void> {
	await request(path, { method: 'POST', auth, body: body ?? {} });
}

// --- sign-in ---------------------------------------------------------------

/** The server's name, also a cheap check that it is reachable at all. */
export async function serverName(): Promise<string | undefined> {
	const response = await request('/System/Info/Public', { timeout: 8_000 });
	const info = (await response.json()) as { ServerName?: string };
	return info.ServerName;
}

/** Signs in with name and password. Throws ApiError 401 for a wrong pair. */
export async function authenticate(
	username: string,
	password: string,
	deviceId: string
): Promise<{ userId: string; userName: string; token: string }> {
	const response = await request('/Users/AuthenticateByName', {
		method: 'POST',
		deviceId,
		body: { Username: username, Pw: password },
		timeout: 15_000
	});
	const body = (await response.json()) as { User: { Id: string; Name: string }; AccessToken: string };
	return { userId: body.User.Id, userName: body.User.Name, token: body.AccessToken };
}

/** Ends the session on the server, so the token stops working. Best effort. */
export async function logout(auth: Auth): Promise<void> {
	await request('/Sessions/Logout', { method: 'POST', auth, timeout: 5_000 });
}

// --- browsing --------------------------------------------------------------

/** Library kinds that hold video, everything else (music, books, photos) is left out. */
const VIDEO_COLLECTIONS = new Set([
	'movies',
	'tvshows',
	'homevideos',
	'musicvideos',
	'boxsets',
	'mixed',
	''
]);

export function isVideoLibrary(view: Item): boolean {
	return VIDEO_COLLECTIONS.has(view.CollectionType ?? '');
}

export async function libraries(auth: Auth): Promise<Item[]> {
	const views = await get<ItemList>(`/Users/${auth.userId}/Views`, auth);
	return (views.Items ?? []).filter(isVideoLibrary);
}

/**
 * What a library or folder holds, one page at a time. Movie and show libraries
 * are listed flat (every movie, every show, however they are filed), anything
 * else folder by folder.
 */
export async function children(
	auth: Auth,
	parent: Item,
	start: number,
	limit: number
): Promise<Page> {
	const flat = itemTypesFor(parent.CollectionType);
	const list = await get<ItemList>(`/Users/${auth.userId}/Items`, auth, {
		ParentId: parent.Id,
		StartIndex: String(start),
		Limit: String(limit),
		Fields: FIELDS,
		SortBy: 'SortName',
		SortOrder: 'Ascending',
		...(flat ? { Recursive: 'true', IncludeItemTypes: flat } : {})
	});
	return { items: list.Items ?? [], total: list.TotalRecordCount ?? 0 };
}

function itemTypesFor(collectionType: string | undefined): string | undefined {
	switch (collectionType) {
		case 'movies':
			return 'Movie';
		case 'tvshows':
			return 'Series';
		case 'musicvideos':
			return 'MusicVideo';
		case 'boxsets':
			return 'BoxSet';
		default:
			return undefined;
	}
}

/** The newest additions to a library. */
export async function latest(auth: Auth, parentId: string, limit: number): Promise<Item[]> {
	return get<Item[]>(`/Users/${auth.userId}/Items/Latest`, auth, {
		ParentId: parentId,
		Limit: String(limit),
		Fields: FIELDS,
		GroupItems: 'true'
	});
}

/** Started and not finished, newest first. */
export async function resumable(auth: Auth, limit: number): Promise<Item[]> {
	const list = await get<ItemList>(`/Users/${auth.userId}/Items/Resume`, auth, {
		Limit: String(limit),
		MediaTypes: 'Video',
		Fields: FIELDS
	});
	return list.Items ?? [];
}

/** The next episode of each show in progress, or of one show with `seriesId`. */
export async function nextUp(auth: Auth, limit: number, seriesId?: string): Promise<Item[]> {
	const list = await get<ItemList>('/Shows/NextUp', auth, {
		UserId: auth.userId,
		Limit: String(limit),
		Fields: FIELDS,
		...(seriesId ? { SeriesId: seriesId } : {})
	});
	return list.Items ?? [];
}

export async function search(auth: Auth, query: string, limit = 60): Promise<Item[]> {
	const list = await get<ItemList>(`/Users/${auth.userId}/Items`, auth, {
		SearchTerm: query,
		Recursive: 'true',
		IncludeItemTypes: 'Movie,Series,Episode,Video,MusicVideo,BoxSet',
		Limit: String(limit),
		Fields: FIELDS
	});
	return list.Items ?? [];
}

export async function item(auth: Auth, id: string): Promise<Item> {
	return get<Item>(`/Users/${auth.userId}/Items/${encodeURIComponent(id)}`, auth);
}

export async function seasons(auth: Auth, seriesId: string): Promise<Item[]> {
	const list = await get<ItemList>(`/Shows/${encodeURIComponent(seriesId)}/Seasons`, auth, {
		UserId: auth.userId,
		Fields: FIELDS
	});
	return list.Items ?? [];
}

/** Every episode of a show in airing order, each with its SeasonId. */
export async function episodes(auth: Auth, seriesId: string): Promise<Item[]> {
	const list = await get<ItemList>(`/Shows/${encodeURIComponent(seriesId)}/Episodes`, auth, {
		UserId: auth.userId,
		Fields: FIELDS
	});
	return list.Items ?? [];
}

export async function setPlayed(auth: Auth, id: string, played: boolean): Promise<void> {
	await request(`/Users/${auth.userId}/PlayedItems/${encodeURIComponent(id)}`, {
		method: played ? 'POST' : 'DELETE',
		auth
	});
}

export async function setFavorite(auth: Auth, id: string, favorite: boolean): Promise<void> {
	await request(`/Users/${auth.userId}/FavoriteItems/${encodeURIComponent(id)}`, {
		method: favorite ? 'POST' : 'DELETE',
		auth
	});
}

// --- playback reports --------------------------------------------------------

export type PlayReport = {
	itemId: string;
	mediaSourceId?: string;
	playSessionId: string;
	transcoding: boolean;
};

/** Shows the playback on the server's dashboard ("now playing"). */
export async function reportStart(auth: Auth, report: PlayReport): Promise<void> {
	await post('/Sessions/Playing', auth, {
		ItemId: report.itemId,
		MediaSourceId: report.mediaSourceId,
		PlaySessionId: report.playSessionId,
		PlayMethod: report.transcoding ? 'Transcode' : 'DirectPlay',
		CanSeek: true,
		IsPaused: false
	});
}

/** Where playback is, every few seconds while it plays and on pause, so the server keeps the position. */
export async function reportProgress(
	auth: Auth,
	report: PlayReport,
	positionTicks: number,
	paused: boolean
): Promise<void> {
	await post('/Sessions/Playing/Progress', auth, {
		ItemId: report.itemId,
		MediaSourceId: report.mediaSourceId,
		PlaySessionId: report.playSessionId,
		PlayMethod: report.transcoding ? 'Transcode' : 'DirectPlay',
		CanSeek: true,
		PositionTicks: positionTicks,
		IsPaused: paused,
		EventName: paused ? 'Pause' : 'TimeUpdate'
	});
}

/** Playback ended: the server saves the position as the resume point, and past ~90% marks it played. */
export async function reportStopped(auth: Auth, report: PlayReport, positionTicks: number) {
	await post('/Sessions/Playing/Stopped', auth, {
		ItemId: report.itemId,
		MediaSourceId: report.mediaSourceId,
		PlaySessionId: report.playSessionId,
		PositionTicks: positionTicks
	});
}

/** Stops the server's transcoder for a play session, so it doesn't run on for nobody. */
export async function stopEncoding(auth: Auth, playSessionId: string): Promise<void> {
	await request('/Videos/ActiveEncodings', {
		method: 'DELETE',
		auth,
		params: { DeviceId: auth.deviceId, PlaySessionId: playSessionId },
		timeout: 5_000
	});
}

// --- URLs handed to the host -------------------------------------------------

export type ImageKind = 'Primary' | 'Thumb' | 'Backdrop';

/** An image of an item, scaled by the server. Images need no token in Emby. */
export function imageUrl(id: string, kind: ImageKind, tag?: string, maxHeight = 480): string {
	const params = new URLSearchParams({ maxHeight: String(maxHeight), quality: '90' });
	if (tag) params.set('tag', tag);
	return `${BASE}/Items/${encodeURIComponent(id)}/Images/${kind}?${params}`;
}

export function streamUrl(itemId: string, source: MediaSource, auth: Auth): string {
	const container = (source.Container ?? 'mp4').split(',')[0];
	const params = new URLSearchParams({
		Static: 'true',
		MediaSourceId: source.Id,
		DeviceId: auth.deviceId,
		api_key: auth.token
	});
	return `${BASE}/Videos/${encodeURIComponent(itemId)}/stream.${container}?${params}`;
}

/** An HLS transcode (or remux, when the codecs fit) at most `maxHeight` tall. */
export function hlsUrl(
	itemId: string,
	source: MediaSource,
	auth: Auth,
	options: { maxHeight?: number; playSessionId: string; audioStreamIndex?: number }
): string {
	const params = new URLSearchParams({
		MediaSourceId: source.Id,
		DeviceId: auth.deviceId,
		PlaySessionId: options.playSessionId,
		VideoCodec: 'h264',
		AudioCodec: 'aac',
		MaxAudioChannels: '2',
		SegmentContainer: 'ts',
		BreakOnNonKeyFrames: 'false',
		api_key: auth.token
	});
	if (options.maxHeight) params.set('MaxHeight', String(options.maxHeight));
	if (options.audioStreamIndex !== undefined) {
		params.set('AudioStreamIndex', String(options.audioStreamIndex));
	}
	return `${BASE}/Videos/${encodeURIComponent(itemId)}/master.m3u8?${params}`;
}

export function subtitleUrl(itemId: string, source: MediaSource, index: number, auth: Auth) {
	const params = new URLSearchParams({ api_key: auth.token });
	return `${BASE}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(source.Id)}/Subtitles/${index}/Stream.vtt?${params}`;
}
