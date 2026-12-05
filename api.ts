// The Emby HTTP API (the documented one, emby.org/docs/api):
// libraries, items, seasons, episodes and the video stream itself. The
// access token is asked for with the account's name and password (auth.ts)
// and everything personal is read from the server when shown.
import { SERVER } from './config';

export class ApiError extends Error {}

export const AUTH_HEADER =
	'MediaBrowser Client="pivi", Device="pivi", DeviceId="pivi", Version="0.1.0"';

export type Item = {
	id: string;
	name: string;
	type: string;
	overview?: string;
	seriesName?: string;
	// Microseconds, Emby's RunTimeTicks.
	durationTicks?: number;
	productionYear?: number;
	premiumOnly?: undefined;
};

async function call<T>(
	path: string,
	params: Record<string, string> = {},
	token?: string
): Promise<T> {
	const query = new URLSearchParams(params);
	const response = await fetch(`${SERVER}${path}?${query}`, {
		headers: {
			'X-Emby-Authorization': AUTH_HEADER,
			...(token ? { 'X-Emby-Token': token } : {})
		},
		signal: AbortSignal.timeout(15_000)
	});
	if (!response.ok) throw new ApiError(`Emby answered ${response.status}`);
	return (await response.json()) as T;
}

export function imageUrl(item: Item): string {
	return `${SERVER}/Items/${item.id}/Images/Primary`;
}

export async function authenticate(
	username: string,
	password: string
): Promise<{ user: { id: string; name: string }; accessToken: string }> {
	const response = await fetch(`${SERVER}/Users/AuthenticateByName`, {
		method: 'POST',
		headers: {
			'X-Emby-Authorization': AUTH_HEADER,
			'content-type': 'application/json'
		},
		body: JSON.stringify({ Username: username, Pw: password }),
		signal: AbortSignal.timeout(10_000)
	});
	if (!response.ok) throw new ApiError(`Emby answered ${response.status}`);
	const body = (await response.json()) as { User: { Id: string; Name: string }; AccessToken: string };
	return { user: { id: body.User.Id, name: body.User.Name }, accessToken: body.AccessToken };
}

type Views = { Items?: Item[] };

export async function libraries(userId: string, token: string): Promise<Item[]> {
	const views = await call<Views>(`/Users/${userId}/Views`, {}, token);
	return views.Items ?? [];
}

type ItemList = { Items?: Item[]; TotalRecordCount?: number };

export async function items(
	userId: string,
	token: string,
	parentId: string,
	types?: string[]
): Promise<Item[]> {
	const list = await call<ItemList>(`/Users/${userId}/Items`, {
		parentId,
		recursive: 'true',
		sortBy: 'SortName',
		...(types ? { includeItemTypes: types.join(',') } : {})
	}, token);
	return list.Items ?? [];
}

export async function search(
	userId: string,
	token: string,
	query: string
): Promise<Item[]> {
	const list = await call<ItemList>(`/Users/${userId}/Items`, {
		searchTerm: query,
		recursive: 'true',
		limit: '40'
	}, token);
	return list.Items ?? [];
}

export async function seasons(
	userId: string,
	token: string,
	seriesId: string
): Promise<Item[]> {
	const list = await call<ItemList>(`/Shows/${seriesId}/Seasons`, { userId }, token);
	return list.Items ?? [];
}

export async function episodes(
	userId: string,
	token: string,
	seasonId: string
): Promise<Item[]> {
	const list = await call<ItemList>(`/Shows/${seasonId}/Episodes`, { userId }, token);
	return list.Items ?? [];
}

type MediaSource = {
	id: string;
	container?: string;
	mediaStreams?: { type: string; codec?: string }[];
};

export async function item(
	userId: string,
	token: string,
	id: string
): Promise<Item & { mediaSources?: MediaSource[] }> {
	return call(`/Users/${userId}/Items/${id}`, {}, token);
}

/** The codec pivi's player names, from the codec Emby reports. */
export function videoCodec(codec: string | undefined): string {
	switch (codec) {
		case 'hevc':
			return 'hevc';
		default:
			return 'avc1';
	}
}

export function audioCodec(codec: string | undefined): string | undefined {
	return codec === 'aac' ? 'mp4a' : codec;
}

/** The direct stream of an item, played as is by the host's player. */
export function streamUrl(itemId: string, sourceId: string | undefined, token: string): string {
	const params = new URLSearchParams({
		Static: 'true',
		api_key: token,
		...(sourceId ? { MediaSourceId: sourceId } : {})
	});
	return `${SERVER}/Videos/${itemId}/stream?${params}`;
}
