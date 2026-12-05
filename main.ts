// Entry point of the Emby app: speaks the host protocol over stdin/stdout
// (see @pivi/sdk/protocol.ts). The libraries, series and episodes come from
// the server's API (api.ts) as the signed-in account (auth.ts), playback is
// the item's direct stream, played by the host.
import type { HomeCard } from '@pivi/sdk/dashboard';
import type { HostIcon } from '@pivi/sdk/icons';
import type { UiNode } from '@pivi/sdk/ui';
import { defineApp } from '@pivi/sdk/app';
import {
	authenticate,
	episodes,
	item,
	items,
	imageUrl,
	libraries,
	search,
	seasons,
	streamUrl,
	videoCodec,
	audioCodec,
	type Item
} from './api';
import { currentSession, isSignedIn, loadSession, signIn, signOut } from './auth';

const SCREEN_ID = 'browse';
const SIDEBAR_WIDTH = '14rem';
const DASHBOARD_CARDS = 15;
const EMPTY_ERROR = "Couldn't load this right now.";

function log(level: 'warn' | 'error', message: string) {
	console.error(`[${level}] ${message}`);
}

// --- state ---------------------------------------------------------------

let libs: Item[] | undefined;
// The library currently browsed, by its id, and its items.
let openLibrary: { item: Item; content?: Item[] } | undefined;
// The open series page, with one shelf of episodes per season.
let openSeries: { item: Item; seasons?: Item[]; episodesBySeason: Map<string, Item[]> } | undefined;
let searchState: { query: string; results?: Item[] } | undefined;
// The sign-in form while nobody is signed in: what was typed so far.
let signInForm: { username: string; password: string } | undefined;
let signInError: string | undefined;
// Keys that last failed to load.
const failed = new Set<string>();

// --- rendering -----------------------------------------------------------

function itemCard(entry: Item): UiNode {
	return {
		type: 'mediaCard',
		title: entry.name,
		meta: entry.type === 'Series' ? 'Series' : entry.type === 'Movie' ? 'Movie' : '',
		image: imageUrl(entry),
		shape: entry.type === 'Series' || entry.type === 'Movie' ? 'poster' : undefined,
		onSelect: `open:${entry.id}`
	};
}

function grid(cards: UiNode[], title?: string): UiNode {
	return { type: 'container', direction: 'row', wrap: true, title, children: cards };
}

function statusMessage(text: string, retry?: string): UiNode {
	return {
		type: 'container',
		direction: 'column',
		center: true,
		children: [
			{ type: 'text', value: text, variant: 'headline' },
			...(retry
				? [{ type: 'button', label: 'Try again', size: 'lg', onSelect: retry } as UiNode]
				: [])
		]
	};
}

function pending(key: string, retry: string): UiNode {
	return failed.has(key) ? statusMessage(EMPTY_ERROR, retry) : { type: 'spinner' };
}

// The name and password form, typed on the on-screen keyboard.
function signInView(): UiNode {
	return {
		type: 'container',
		direction: 'column',
		center: true,
		panel: true,
		children: [
			{ type: 'text', value: 'Sign in to Emby', variant: 'headline' },
			{
				type: 'textInput',
				label: 'Username',
				placeholder: 'Username',
				onInput: 'signInUsername',
				onSubmit: 'signInSubmit'
			},
			{
				type: 'textInput',
				label: 'Password',
				placeholder: 'Password',
				secret: true,
				onSubmit: 'signInSubmit'
			},
			...(signInError ? [{ type: 'text', value: signInError, variant: 'body' } as UiNode] : []),
			{
				type: 'button',
				label: 'Sign in',
				variant: 'solid',
				size: 'lg',
				onSelect: 'signInSubmit'
			}
		]
	};
}

function librariesView(): UiNode {
	if (!libs) return pending('libraries', 'nav:libraries');
	if (libs.length === 0) return statusMessage('This server has no libraries.');
	return grid(libs.map(itemCard), 'Libraries');
}

function libraryView(): UiNode {
	if (!openLibrary) return librariesView();
	const content = openLibrary.content;
	if (!content) return pending(`library:${openLibrary.item.id}`, 'backToLibraries');
	return grid(content.map(itemCard), openLibrary.item.name);
}

function backButton(label: string, onSelect = 'back'): UiNode {
	return {
		type: 'container',
		direction: 'row',
		children: [
			{ type: 'button', label, icon: 'arrow-left', variant: 'soft', size: 'md', onSelect }
		]
	};
}

function episodeCard(entry: Item): UiNode {
	return {
		type: 'mediaCard',
		title: entry.name,
		meta: entry.seriesName ?? '',
		image: imageUrl(entry),
		badge: entry.durationTicks
			? `${Math.round(entry.durationTicks / 600_000_000)} min`
			: undefined,
		action: { type: 'session', sessionId: entry.id }
	};
}

function seriesView(open: NonNullable<typeof openSeries>): UiNode {
	const shelves: UiNode[] = [];
	for (const season of open.seasons ?? []) {
		const seasonEpisodes = open.episodesBySeason.get(season.id);
		if (seasonEpisodes?.length) {
			shelves.push({
				type: 'shelf',
				title: season.name,
				children: seasonEpisodes.map(episodeCard)
			});
		}
	}
	const about: UiNode[] = [];
	about.push({ type: 'text', value: open.item.name, variant: 'display' });
	if (open.item.overview) {
		about.push({ type: 'text', value: open.item.overview, variant: 'body', lines: 4 });
	}
	const body: UiNode[] =
		open.seasons === undefined
			? [pending(`series:${open.item.id}`, `open:${open.item.id}`)]
			: [...about, ...shelves];
	return {
		type: 'container',
		direction: 'column',
		children: [backButton('Back to library', 'backToLibrary'), ...body]
	};
}

function searchView(): UiNode {
	if (!searchState) return statusMessage('Type something to search.');
	const { query, results } = searchState;
	if (!results) return pending('search', 'retrySearch');
	if (results.length === 0) return statusMessage(`No results for "${query}".`);
	return grid(results.map(itemCard), `Results for "${query}"`);
}

function mainView(): UiNode {
	if (!isSignedIn()) return signInView();
	if (openSeries) return seriesView(openSeries);
	if (openLibrary) return libraryView();
	if (searchState) return searchView();
	return librariesView();
}

function sidebar(): UiNode {
	if (!isSignedIn()) {
		return {
			type: 'container',
			direction: 'column',
			width: SIDEBAR_WIDTH,
			sticky: true,
			children: []
		};
	}
	return {
		type: 'container',
		direction: 'column',
		width: SIDEBAR_WIDTH,
		sticky: true,
		justify: 'between',
		children: [
			{
				type: 'container',
				direction: 'column',
				children: [
					{
						type: 'textInput',
						label: 'Search',
						placeholder: 'Search',
						search: true,
						onInput: 'typing',
						onSubmit: 'search'
					},
					{ type: 'button', label: 'Libraries', variant: 'nav', icon: 'grid', onSelect: 'nav:libraries' }
				]
			},
			{
				type: 'container',
				direction: 'column',
				children: [
					{
						type: 'text',
						value: currentSession()?.userName ?? 'Signed in',
						variant: 'title'
					},
					{
						type: 'button',
						label: 'Sign out',
						variant: 'nav',
						icon: 'log-out',
						onSelect: 'signOut'
					}
				]
			}
		]
	};
}

function publishScreen() {
	app.publishScreen({
		screenId: SCREEN_ID,
		root: {
			type: 'container',
			direction: 'row',
			alignStart: true,
			children: [sidebar(), { type: 'container', direction: 'column', grow: true, children: [mainView()] }]
		}
	});
}

function itemToCard(entry: Item): HomeCard {
	return {
		kind: 'suggestion',
		id: entry.id,
		title: entry.name,
		meta: 'Emby',
		image: imageUrl(entry),
		action: { type: 'screen', screenId: SCREEN_ID }
	};
}

function publishDashboard() {
	// What the dashboard shows: the newest of the first library, or nothing
	// while it hasn't loaded.
	const entries = openLibrary?.content ?? [];
	app.publishDashboard({ cards: entries.slice(0, DASHBOARD_CARDS).map(itemToCard) });
}

// --- loading -------------------------------------------------------------

function session() {
	const current = currentSession();
	if (!current) throw new Error('Nobody is signed in');
	return current;
}

async function load(key: string, run: () => Promise<void>) {
	failed.delete(key);
	try {
		await run();
	} catch (err) {
		failed.add(key);
		log('error', `${key} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	publishScreen();
}

function loadLibraries() {
	return load('libraries', async () => {
		const current = session();
		libs = await libraries(current.userId, current.accessToken);
	});
}

async function loadDashboard() {
	if (!openLibrary?.content) {
		const current = session();
		const first = libs?.[0] ?? (await libraries(current.userId, current.accessToken))[0];
		if (first) {
			await load(`library:${first.id}`, async () => {
				openLibrary = {
					item: first,
					content: await items(current.userId, current.accessToken, first.id)
				};
			});
		}
	}
	publishDashboard();
}

// --- events --------------------------------------------------------------

let typingTimer: ReturnType<typeof setTimeout> | undefined;

function textOf(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

async function runSearch(query: string) {
	const current: NonNullable<typeof searchState> = { query };
	searchState = current;
	openLibrary = undefined;
	openSeries = undefined;
	failed.delete('search');
	publishScreen();
	try {
		const auth = session();
		current.results = await search(auth.userId, auth.accessToken, query);
	} catch (err) {
		if (searchState === current) failed.add('search');
		log('error', `search "${query}" failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (searchState === current) publishScreen();
}

function onTyping(value: unknown) {
	const text = textOf(value);
	clearTimeout(typingTimer);
	if (text.length >= 2) typingTimer = setTimeout(() => void runSearch(text), 400);
}

function onSearch(value: unknown) {
	clearTimeout(typingTimer);
	const text = textOf(value);
	if (text) void runSearch(text);
}

function onSignInUsername(value: unknown) {
	signInForm = { username: textOf(value), password: signInForm?.password ?? '' };
}

async function onSignInSubmit() {
	const username = signInForm?.username ?? '';
	const password = signInForm?.password ?? '';
	if (!username) {
		signInError = 'Enter your username.';
		publishScreen();
		return;
	}
	try {
		const result = await authenticate(username, password);
		await signIn(result.user.id, result.user.name, result.accessToken);
		signInForm = undefined;
		signInError = undefined;
		libs = undefined;
		openLibrary = undefined;
		openSeries = undefined;
		publishScreen();
		await loadLibraries();
	} catch (err) {
		signInError = err instanceof Error ? err.message : 'Signing in failed.';
		log('error', `sign-in failed: ${signInError}`);
		publishScreen();
	}
}

async function onSignOut() {
	await signOut();
	libs = undefined;
	openLibrary = undefined;
	openSeries = undefined;
	searchState = undefined;
	publishScreen();
}

async function onOpen(id: string) {
	// A library opens its content, a series its seasons and episodes.
	const current = session();
	const library = libs?.find((entry) => entry.id === id);
	if (library) {
		openSeries = undefined;
		openLibrary = { item: library };
		publishScreen();
		await load(`library:${id}`, async () => {
			openLibrary = {
				item: library,
				content: await items(current.userId, current.accessToken, id)
			};
			publishDashboard();
		});
		return;
	}
	const seriesItem: Item = { id, name: 'Series', type: 'Series' };
	openLibrary = undefined;
	openSeries = { item: seriesItem, episodesBySeason: new Map() };
	failed.delete(`series:${id}`);
	publishScreen();
	try {
		openSeries.seasons = await seasons(current.userId, current.accessToken, id);
		const [first] = openSeries.seasons;
		if (first) {
			openSeries.episodesBySeason.set(
				first.id,
				await episodes(current.userId, current.accessToken, first.id)
			);
		}
	} catch (err) {
		failed.add(`series:${id}`);
		log('error', `series ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	publishScreen();
}

function routeUiEvent(eventId: string, value: unknown) {
	if (eventId === 'typing') return onTyping(value);
	if (eventId === 'search') return onSearch(value);
	if (eventId === 'retrySearch') return searchState && void runSearch(searchState.query);
	if (eventId === 'signInUsername') return onSignInUsername(value);
	if (eventId === 'signInSubmit') return void onSignInSubmit();
	if (eventId === 'signOut') return void onSignOut();
	if (eventId === 'back') {
		openLibrary = undefined;
		openSeries = undefined;
		publishScreen();
		return;
	}
	if (eventId === 'backToLibraries') {
		openLibrary = undefined;
		openSeries = undefined;
		publishScreen();
		return;
	}
	if (eventId === 'backToLibrary') {
		openSeries = undefined;
		publishScreen();
		return;
	}
	if (eventId === 'nav:libraries') {
		openLibrary = undefined;
		openSeries = undefined;
		searchState = undefined;
		publishScreen();
		return void loadLibraries();
	}
	const match = /^open:(.+)$/.exec(eventId);
	if (match) void onOpen(match[1]);
}

// --- protocol ------------------------------------------------------------

let activated = false;

const app = defineApp(() => ({
	onActivate() {
		activated = true;
		return loadSession().then(() => {
			publishScreen();
			if (isSignedIn()) return loadLibraries();
		});
	},

	onLocale() {
		if (activated) publishScreen();
	},

	// The newest of the first library goes stale as the server changes, reload.
	onRefreshDashboard() {
		if (activated && isSignedIn()) void loadDashboard();
	},

	onUiEvent(event) {
		if (event.screenId === SCREEN_ID) routeUiEvent(event.eventId, event.value);
	},

	resolveStream: async ({ sessionId }) => {
		const current = session();
		const detail = await item(current.userId, current.accessToken, sessionId);
		const source = detail.mediaSources?.[0];
		return {
			videoUrl: streamUrl(sessionId, source?.id, current.accessToken),
			// The host plays a single URL as is: only mp4/webm files, everything
			// else (mkv, avi) may fail until this asks the server to transcode.
			videoContainer: 'mp4',
			vcodec: videoCodec(
				source?.mediaStreams?.find((stream) => stream.type === 'Video')?.codec
			),
			acodec: audioCodec(
				source?.mediaStreams?.find((stream) => stream.type === 'Audio')?.codec
			),
			title: detail.seriesName ? `${detail.seriesName}: ${detail.name}` : detail.name,
			duration: detail.durationTicks ? Math.round(detail.durationTicks / 10_000_000) : 0
		};
	}
}));
