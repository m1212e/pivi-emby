// Entry point of the Emby app: speaks the host protocol over stdin/stdout
// (see @pivi/sdk/protocol.ts). Libraries, shows and movies come from the
// server's API (api.ts) as the signed-in account (auth.ts). Playback is the
// file itself when the TV plays it, else an HLS transcode (playback.ts),
// played by the host.
//
// One screen with a sidebar (search, home, one entry per library, the account)
// and a stack of pages beside it: a library, a folder, a show, a movie's
// details, search results. Back pops the stack.
import type { HomeCard } from '@pivi/sdk/dashboard';
import type { HostIcon } from '@pivi/sdk/icons';
import type { PlaybackProgress, ResolvedStream } from '@pivi/sdk/protocol';
import type { UiNode } from '@pivi/sdk/ui';
import { defineApp } from '@pivi/sdk/app';
import {
	ApiError,
	authenticate,
	children,
	episodes,
	imageUrl,
	item,
	latest,
	libraries,
	logout,
	nextUp,
	reportProgress,
	reportStart,
	reportStopped,
	search,
	seasons,
	serverName,
	setFavorite,
	setPlayed,
	stopEncoding,
	type Item,
	type PlayReport
} from './api';
import { currentDeviceId, currentSession, isSignedIn, loadSession, signIn, signOut } from './auth';
import { SERVER } from './config';
import { displayTitle, planStream } from './playback';
import { ProgressStore, resumePosition } from './progress';

const SCREEN_ID = 'browse';
const SIDEBAR_WIDTH = '14rem';
const DASHBOARD_CARDS = 15;
const PAGE_SIZE = 60;
const SHELF_SIZE = 20;
const LOAD_ERROR = "Couldn't load this right now.";
const SERVER_HOST = new URL(SERVER).host;

function log(level: 'info' | 'warn' | 'error', message: string) {
	console.error(`[${level}] ${message}`);
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// --- state ---------------------------------------------------------------

type Shelf = { title: string; items: Item[] };

type HomePage = { kind: 'home'; nextUp?: Item[]; shelves?: Shelf[] };
type ListPage = {
	kind: 'list';
	parent: Item;
	items: Item[];
	total?: number;
	loading: boolean;
};
type SeriesPage = {
	kind: 'series';
	series: Item;
	seasons?: Item[];
	episodes?: Item[];
	nextUp?: Item | null;
};
type DetailPage = { kind: 'detail'; item: Item; full: boolean };
type SearchPage = { kind: 'search'; query: string; results?: Item[] };
type Page = HomePage | ListPage | SeriesPage | DetailPage | SearchPage;

// The page shown is the last one, Back pops it. The sidebar starts a new stack.
let stack: Page[] = [{ kind: 'home' }];
// Which sidebar entry is lit: 'home', 'search' or a library id.
let section = 'home';
let libs: Item[] | undefined;
// Every item shown so far by id, so an event naming one knows what it is.
const known = new Map<string, Item>();
const KNOWN_LIMIT = 5_000;
// Keys that last failed to load, shown with a retry button.
const failed = new Set<string>();

// Sign-in: the server's name (undefined until asked, null when unreachable),
// what was typed so far and what went wrong.
let server: { name?: string | null } = {};
let form = { username: '', password: '' };
let signInError: string | undefined;
let signingIn = false;
// The home dashboard's cards, refreshed when the home screen opens.
let dashboardItems: Item[] = [];

function top(): Page {
	return stack[stack.length - 1]!;
}

function remember(items: Item[]): Item[] {
	if (known.size > KNOWN_LIMIT) known.clear();
	for (const entry of items) known.set(entry.Id, entry);
	return items;
}

// --- formatting ----------------------------------------------------------

function runtime(ticks: number | undefined): string | undefined {
	if (!ticks) return undefined;
	const minutes = Math.round(ticks / 600_000_000);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function episodeCode(entry: Item): string | undefined {
	if (entry.IndexNumber === undefined) return undefined;
	return entry.ParentIndexNumber !== undefined
		? `S${entry.ParentIndexNumber}:E${entry.IndexNumber}`
		: `E${entry.IndexNumber}`;
}

function progressOf(entry: Item): number | undefined {
	const percent = entry.UserData?.PlayedPercentage;
	if (!percent || entry.UserData?.Played) return undefined;
	return Math.min(1, Math.max(0, percent / 100));
}

function watchedBadge(entry: Item): string | undefined {
	if (entry.UserData?.Played) return 'Watched';
	if (entry.Type === 'Series' && entry.UserData?.UnplayedItemCount) {
		return `${entry.UserData.UnplayedItemCount} new`;
	}
	return runtime(entry.RunTimeTicks);
}

function metaLine(entry: Item): string {
	switch (entry.Type) {
		case 'Episode':
			return [entry.SeriesName, episodeCode(entry)].filter(Boolean).join(' · ');
		case 'Series':
			return entry.ProductionYear ? `Show · ${entry.ProductionYear}` : 'Show';
		case 'Movie':
			return entry.ProductionYear ? `Movie · ${entry.ProductionYear}` : 'Movie';
		case 'BoxSet':
			return 'Collection';
		case 'Folder':
		case 'CollectionFolder':
			return entry.ChildCount ? `${entry.ChildCount} items` : 'Folder';
		default:
			return entry.ProductionYear ? String(entry.ProductionYear) : '';
	}
}

// --- images --------------------------------------------------------------

function posterImage(entry: Item): { image: string; fallbackImage?: string } {
	const own = imageUrl(entry.Id, 'Primary', entry.ImageTags?.Primary);
	if (entry.Type === 'Episode' && entry.SeriesId) {
		return {
			image: own,
			fallbackImage: imageUrl(entry.SeriesId, 'Primary', entry.SeriesPrimaryImageTag)
		};
	}
	return { image: own };
}

// Wide pictures for episodes and the dashboard: the item's thumb, its own
// primary (an episode's is a frame), then the show's backdrop.
function wideImage(entry: Item): { image: string; fallbackImage?: string } {
	if (entry.ImageTags?.Thumb) return { image: imageUrl(entry.Id, 'Thumb', entry.ImageTags.Thumb) };
	if (entry.Type === 'Episode') {
		return {
			image: imageUrl(entry.Id, 'Primary', entry.ImageTags?.Primary),
			fallbackImage: entry.ParentThumbItemId
				? imageUrl(entry.ParentThumbItemId, 'Thumb', entry.ParentThumbImageTag)
				: entry.SeriesId
					? imageUrl(entry.SeriesId, 'Primary', entry.SeriesPrimaryImageTag)
					: undefined
		};
	}
	if (entry.BackdropImageTags?.length) {
		return {
			image: imageUrl(entry.Id, 'Backdrop', entry.BackdropImageTags[0], 720),
			fallbackImage: imageUrl(entry.Id, 'Primary', entry.ImageTags?.Primary)
		};
	}
	return { image: imageUrl(entry.Id, 'Primary', entry.ImageTags?.Primary) };
}

// --- actions -------------------------------------------------------------

/**
 * Playing an episode continues with the show's next one, anything else ends
 * after itself. Either way the player asks resolveNext at the end, which is
 * where it is marked as watched.
 */
function playAction(entry: Item, fromStart = false) {
	return {
		type: 'session' as const,
		sessionId: fromStart ? `${entry.Id}${FROM_START}` : entry.Id,
		context: entry.Type === 'Episode' && entry.SeriesId ? `series:${entry.SeriesId}` : 'single'
	};
}

function isPlayable(entry: Item): boolean {
	return ['Movie', 'Episode', 'Video', 'MusicVideo', 'Trailer'].includes(entry.Type);
}

// --- rendering -----------------------------------------------------------

function itemCard(entry: Item): UiNode {
	if (entry.Type === 'Episode') return episodeCard(entry, true);
	const poster = entry.Type === 'Movie' || entry.Type === 'Series' || entry.Type === 'BoxSet';
	return {
		type: 'mediaCard',
		title: entry.Name,
		meta: metaLine(entry),
		...(poster ? posterImage(entry) : wideImage(entry)),
		shape: poster ? 'poster' : 'video',
		stacked: entry.IsFolder && entry.Type !== 'Series' ? true : undefined,
		badge: watchedBadge(entry),
		progress: progressOf(entry),
		onSelect: `open:${entry.Id}`
	};
}

function episodeCard(entry: Item, withShow: boolean): UiNode {
	const code = episodeCode(entry);
	return {
		type: 'mediaCard',
		title: withShow ? entry.Name : code ? `${code.replace(/^S\d+:/, '')} · ${entry.Name}` : entry.Name,
		meta: withShow ? metaLine(entry) : (entry.Overview?.split('\n')[0] ?? ''),
		...wideImage(entry),
		shape: 'video',
		badge: watchedBadge(entry),
		progress: progressOf(entry),
		action: playAction(entry)
	};
}

function grid(cards: UiNode[], title?: string): UiNode {
	return { type: 'container', direction: 'row', wrap: true, title, children: cards };
}

function statusMessage(text: string, options: { retry?: string; icon?: HostIcon } = {}): UiNode {
	return {
		type: 'container',
		direction: 'column',
		center: true,
		children: [
			{ type: 'icon', path: options.icon ?? 'tv', size: 'large' },
			{ type: 'text', value: text, variant: 'headline' },
			...(options.retry
				? [{ type: 'button', label: 'Try again', size: 'lg', onSelect: options.retry } as UiNode]
				: [])
		]
	};
}

function pending(key: string, retry: string): UiNode {
	return failed.has(key) ? statusMessage(LOAD_ERROR, { retry, icon: 'alert' }) : { type: 'spinner' };
}

function backButton(): UiNode {
	return {
		type: 'container',
		direction: 'row',
		children: [{ type: 'button', label: 'Back', icon: 'arrow-left', variant: 'soft', size: 'md', onSelect: 'back' }]
	};
}

// The name and password form, typed on the on-screen keyboard. The inputs
// keep their place in the tree so what was typed survives a republish.
function signInView(): UiNode {
	if (server.name === null) {
		return statusMessage(`Couldn't reach your Emby server at ${SERVER_HOST}.`, {
			retry: 'retryServer',
			icon: 'alert'
		});
	}
	return {
		type: 'container',
		direction: 'column',
		center: true,
		panel: true,
		children: [
			{ type: 'icon', path: 'user', size: 'large' },
			{
				type: 'text',
				value: server.name ? `Sign in to ${server.name}` : 'Sign in to Emby',
				variant: 'headline'
			},
			{ type: 'text', value: SERVER_HOST, variant: 'subtitle' },
			{
				type: 'textInput',
				label: 'Username',
				placeholder: 'Username',
				onInput: 'signInUsername',
				onSubmit: 'signInUsernameDone'
			},
			{
				type: 'textInput',
				label: 'Password',
				placeholder: 'Password',
				secret: true,
				onInput: 'signInPassword',
				onSubmit: 'signInPasswordDone'
			},
			{
				type: 'button',
				label: signingIn ? 'Signing in…' : 'Sign in',
				icon: 'log-in',
				variant: 'solid',
				size: 'lg',
				onSelect: 'signInSubmit'
			},
			{ type: 'text', value: signInError ?? ' ', variant: 'body' }
		]
	};
}

function homeView(page: HomePage): UiNode {
	if (!page.shelves) return pending('home', 'reloadHome');
	const shelves: UiNode[] = [];
	if (page.nextUp?.length) {
		shelves.push({
			type: 'shelf',
			title: 'Next up',
			children: page.nextUp.map((entry) => episodeCard(entry, true))
		});
	}
	for (const shelf of page.shelves) {
		if (shelf.items.length) {
			shelves.push({ type: 'shelf', title: shelf.title, children: shelf.items.map(itemCard) });
		}
	}
	if (shelves.length === 0) {
		return statusMessage(
			libs?.length ? 'Nothing here yet. Add some videos to your libraries.' : 'This server has no video libraries.',
			{ icon: 'film' }
		);
	}
	return { type: 'container', direction: 'column', children: shelves };
}

function listView(page: ListPage, withBack: boolean): UiNode {
	const key = `list:${page.parent.Id}`;
	const header = withBack ? [backButton()] : [];
	if (page.total === undefined) {
		return { type: 'container', direction: 'column', children: [...header, pending(key, 'retryList')] };
	}
	if (page.items.length === 0) {
		return {
			type: 'container',
			direction: 'column',
			children: [...header, statusMessage(`${page.parent.Name} is empty.`, { icon: 'folder' })]
		};
	}
	const more = page.items.length < page.total;
	const cards = page.items.map(itemCard);
	const poster = ['movies', 'tvshows', 'boxsets'].includes(page.parent.CollectionType ?? '');
	if (more && !failed.has(key)) {
		for (let i = 0; i < 6; i++) cards.push({ type: 'skeleton', shape: poster ? 'poster' : 'video' });
	}
	const container: UiNode = {
		type: 'container',
		direction: 'row',
		wrap: true,
		title: `${page.parent.Name} · ${page.total}`,
		children: cards,
		...(more ? { onReachEnd: 'more' } : {})
	};
	return { type: 'container', direction: 'column', children: [...header, container] };
}

function detailButtons(entry: Item): UiNode[] {
	const buttons: UiNode[] = [];
	if (isPlayable(entry)) {
		const progress = progressOf(entry);
		buttons.push({
			type: 'button',
			label: entry.UserData?.Played ? 'Play again' : progress ? 'Resume' : 'Play',
			icon: 'play',
			variant: 'solid',
			size: 'lg',
			action: playAction(entry)
		});
		if (progress) {
			buttons.push({
				type: 'button',
				label: 'Play from start',
				icon: 'refresh',
				variant: 'soft',
				size: 'lg',
				action: playAction(entry, true)
			});
		}
		buttons.push({
			type: 'button',
			label: entry.UserData?.Played ? 'Mark unwatched' : 'Mark watched',
			icon: entry.UserData?.Played ? 'x' : 'check',
			variant: 'soft',
			size: 'lg',
			onSelect: `togglePlayed:${entry.Id}`
		});
	}
	buttons.push({
		type: 'button',
		label: entry.UserData?.IsFavorite ? 'Favorite' : 'Add to favorites',
		icon: 'heart',
		variant: 'soft',
		size: 'lg',
		selected: entry.UserData?.IsFavorite,
		onSelect: `toggleFavorite:${entry.Id}`
	});
	return buttons;
}

function facts(entry: Item): string {
	return [
		entry.ProductionYear ? String(entry.ProductionYear) : undefined,
		runtime(entry.RunTimeTicks),
		entry.OfficialRating,
		entry.CommunityRating ? `★ ${entry.CommunityRating.toFixed(1)}` : undefined,
		entry.Genres?.slice(0, 3).join(', ') || undefined
	]
		.filter(Boolean)
		.join(' · ');
}

function aboutBlock(entry: Item, extra: UiNode[]): UiNode {
	const poster = posterImage(entry);
	const text: UiNode[] = [
		{ type: 'text', value: entry.Type === 'Episode' ? displayTitle(entry) : entry.Name, variant: 'display', lines: 2 }
	];
	const line = facts(entry);
	if (line) text.push({ type: 'text', value: line, variant: 'subtitle' });
	const progress = progressOf(entry);
	if (entry.UserData?.Played) text.push({ type: 'text', value: 'Watched', variant: 'subtitle' });
	else if (progress) {
		text.push({ type: 'text', value: `${Math.round(progress * 100)}% watched`, variant: 'subtitle' });
	}
	if (entry.Overview) text.push({ type: 'text', value: entry.Overview, variant: 'body', lines: 6 });
	text.push(...extra);
	return {
		type: 'container',
		direction: 'row',
		alignStart: true,
		children: [
			{
				type: 'image',
				src: poster.image,
				aspect: entry.Type === 'Episode' ? 'video' : 'poster',
				width: entry.Type === 'Episode' ? '24rem' : '16rem'
			},
			{ type: 'container', direction: 'column', grow: true, children: text }
		]
	};
}

function detailView(page: DetailPage): UiNode {
	const row: UiNode = { type: 'container', direction: 'row', children: detailButtons(page.item) };
	return {
		type: 'container',
		direction: 'column',
		children: [backButton(), aboutBlock(page.item, [row])]
	};
}

function seriesView(page: SeriesPage): UiNode {
	const key = `series:${page.series.Id}`;
	const buttons: UiNode[] = [];
	if (page.nextUp) {
		const code = episodeCode(page.nextUp);
		buttons.push({
			type: 'button',
			label: code ? `Play ${code}` : `Play ${page.nextUp.Name}`,
			icon: 'play',
			variant: 'solid',
			size: 'lg',
			action: playAction(page.nextUp)
		});
	}
	buttons.push(...detailButtons(page.series));
	const body: UiNode[] = [
		aboutBlock(page.series, [{ type: 'container', direction: 'row', children: buttons }])
	];
	if (!page.seasons || !page.episodes) body.push(pending(key, 'retrySeries'));
	else if (page.episodes.length === 0) body.push(statusMessage('No episodes yet.', { icon: 'tv' }));
	else {
		const bySeason = new Map<string, Item[]>();
		for (const episode of page.episodes) {
			const id = episode.SeasonId ?? '';
			bySeason.set(id, [...(bySeason.get(id) ?? []), episode]);
		}
		const titled = new Set<string>();
		for (const season of page.seasons) {
			const list = bySeason.get(season.Id);
			if (!list?.length) continue;
			titled.add(season.Id);
			body.push({ type: 'shelf', title: season.Name, children: list.map((e) => episodeCard(e, false)) });
		}
		// Episodes Emby files under no season it listed, so none goes missing.
		const rest = page.episodes.filter((e) => !titled.has(e.SeasonId ?? ''));
		if (rest.length) {
			body.push({ type: 'shelf', title: 'More episodes', children: rest.map((e) => episodeCard(e, false)) });
		}
	}
	return { type: 'container', direction: 'column', children: [backButton(), ...body] };
}

function searchView(page: SearchPage, withBack: boolean): UiNode {
	const header = withBack ? [backButton()] : [];
	const wrap = (node: UiNode): UiNode => ({ type: 'container', direction: 'column', children: [...header, node] });
	if (!page.query) return wrap(statusMessage('Type something to search.', { icon: 'search' }));
	if (!page.results) return wrap(pending('search', 'retrySearch'));
	if (page.results.length === 0) return wrap(statusMessage(`No results for "${page.query}".`, { icon: 'search' }));
	const groups: [string, (entry: Item) => boolean][] = [
		['Movies', (e) => e.Type === 'Movie'],
		['Shows', (e) => e.Type === 'Series'],
		['Episodes', (e) => e.Type === 'Episode'],
		['More', (e) => !['Movie', 'Series', 'Episode'].includes(e.Type)]
	];
	const shelves: UiNode[] = [];
	for (const [title, match] of groups) {
		const entries = page.results.filter(match);
		if (entries.length) shelves.push({ type: 'shelf', title, children: entries.map(itemCard) });
	}
	return {
		type: 'container',
		direction: 'column',
		children: [...header, { type: 'text', value: `Results for "${page.query}"`, variant: 'headline' }, ...shelves]
	};
}

function pageView(): UiNode {
	if (!isSignedIn()) return signInView();
	const page = top();
	const nested = stack.length > 1;
	switch (page.kind) {
		case 'home':
			return homeView(page);
		case 'list':
			return listView(page, nested);
		case 'series':
			return seriesView(page);
		case 'detail':
			return detailView(page);
		case 'search':
			return searchView(page, nested);
	}
}

const LIBRARY_ICONS: Record<string, HostIcon> = {
	movies: 'film',
	tvshows: 'tv',
	homevideos: 'video',
	musicvideos: 'music',
	boxsets: 'library'
};

function sidebar(): UiNode {
	if (!isSignedIn()) {
		return { type: 'container', direction: 'column', width: SIDEBAR_WIDTH, sticky: true, children: [] };
	}
	const nav: UiNode[] = [
		{
			type: 'textInput',
			label: 'Search',
			placeholder: 'Search',
			search: true,
			onInput: 'typing',
			onSubmit: 'search'
		},
		{
			type: 'button',
			label: 'Home',
			variant: 'nav',
			icon: 'home',
			selected: section === 'home',
			onSelect: 'nav:home'
		}
	];
	for (const lib of libs ?? []) {
		nav.push({
			type: 'button',
			label: lib.Name,
			variant: 'nav',
			icon: LIBRARY_ICONS[lib.CollectionType ?? ''] ?? 'folder',
			selected: section === lib.Id,
			onSelect: `nav:${lib.Id}`
		});
	}
	return {
		type: 'container',
		direction: 'column',
		width: SIDEBAR_WIDTH,
		sticky: true,
		justify: 'between',
		children: [
			{ type: 'container', direction: 'column', children: nav },
			{
				type: 'container',
				direction: 'column',
				children: [
					{ type: 'text', value: currentSession()?.userName || 'Signed in', variant: 'title' },
					{ type: 'text', value: server.name || SERVER_HOST, variant: 'body' },
					{ type: 'button', label: 'Sign out', variant: 'nav', icon: 'log-out', onSelect: 'signOut' }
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
			children: [sidebar(), { type: 'container', direction: 'column', grow: true, children: [pageView()] }]
		}
	});
}

function homeCard(entry: Item): HomeCard {
	const wide = wideImage(entry);
	const action = isPlayable(entry) ? playAction(entry) : { type: 'screen' as const, screenId: SCREEN_ID };
	const progress = progressOf(entry);
	const title = entry.Type === 'Episode' ? entry.SeriesName ?? entry.Name : entry.Name;
	const meta = entry.Type === 'Episode' ? [episodeCode(entry), entry.Name].filter(Boolean).join(' · ') : metaLine(entry);
	if (progress) {
		return { kind: 'resume', id: entry.Id, title, subtitle: meta, ...wide, progress, action };
	}
	return { kind: 'suggestion', id: entry.Id, title, meta: meta || 'Emby', ...wide, action };
}

function publishDashboard() {
	if (!isSignedIn()) {
		app.publishDashboard({ cards: [] });
		return;
	}
	app.publishDashboard({ cards: dashboardItems.slice(0, DASHBOARD_CARDS).map(homeCard) });
}

// --- loading -------------------------------------------------------------

function auth() {
	const current = currentSession();
	if (!current) throw new Error('Nobody is signed in');
	return current;
}

/** A token the server no longer accepts: back to the sign-in form. */
async function handleExpired(err: unknown): Promise<boolean> {
	if (!(err instanceof ApiError) || err.status !== 401) return false;
	// Another load already noticed.
	if (!isSignedIn()) return true;
	log('warn', 'the server refused the saved session, signing out');
	await resetSession();
	signInError = 'Your session ended. Please sign in again.';
	publishScreen();
	publishDashboard();
	return true;
}

/** Runs a load for the page that asked, and drops the result if it is no longer shown. */
async function load(key: string, run: () => Promise<void>) {
	failed.delete(key);
	try {
		await run();
	} catch (err) {
		if (await handleExpired(err)) return;
		failed.add(key);
		log('error', `${key} failed: ${describe(err)}`);
	}
	publishScreen();
}

async function ensureLibraries(): Promise<Item[]> {
	libs ??= remember(await libraries(auth()));
	return libs;
}

function loadHome(page: HomePage) {
	return load('home', async () => {
		const current = auth();
		const views = await ensureLibraries();
		const [next, ...latestLists] = await Promise.all([
			nextUp(current, SHELF_SIZE).catch((err) => {
				log('warn', `next up failed: ${describe(err)}`);
				return [] as Item[];
			}),
			...views.map((view) =>
				latest(current, view.Id, SHELF_SIZE).catch((err) => {
					log('warn', `latest in ${view.Name} failed: ${describe(err)}`);
					return [] as Item[];
				})
			)
		]);
		page.nextUp = remember(next ?? []);
		page.shelves = views.map((view, i) => ({
			title: `Latest in ${view.Name}`,
			items: remember(latestLists[i] ?? [])
		}));
		dashboardItems = [...page.nextUp, ...page.shelves.flatMap((shelf) => shelf.items)];
		publishDashboard();
	});
}

function loadMore(page: ListPage) {
	if (page.loading || (page.total !== undefined && page.items.length >= page.total)) return;
	page.loading = true;
	return load(`list:${page.parent.Id}`, async () => {
		try {
			const next = await children(auth(), page.parent, page.items.length, PAGE_SIZE);
			// Items can move between pages while the library changes, keep each once.
			const seen = new Set(page.items.map((entry) => entry.Id));
			page.items.push(...remember(next.items).filter((entry) => !seen.has(entry.Id)));
			page.total = next.items.length === 0 ? page.items.length : next.total;
		} finally {
			page.loading = false;
		}
	});
}

function loadSeries(page: SeriesPage) {
	return load(`series:${page.series.Id}`, async () => {
		const current = auth();
		const id = page.series.Id;
		const [full, seasonList, episodeList, next] = await Promise.all([
			item(current, id),
			seasons(current, id),
			episodes(current, id),
			nextUp(current, 1, id).catch(() => [] as Item[])
		]);
		page.series = remember([full])[0]!;
		page.seasons = seasonList;
		page.episodes = remember(episodeList);
		// No next episode (all watched, or not started): start at the first unwatched, else the first.
		page.nextUp =
			next[0] ?? episodeList.find((episode) => !episode.UserData?.Played) ?? episodeList[0] ?? null;
	});
}

function loadDetail(page: DetailPage) {
	return load(`detail:${page.item.Id}`, async () => {
		page.item = remember([await item(auth(), page.item.Id)])[0]!;
		page.full = true;
	});
}

async function runSearch(query: string) {
	const page: SearchPage = { kind: 'search', query };
	stack = [page];
	section = 'search';
	publishScreen();
	if (!query) return;
	await load('search', async () => {
		const results = await search(auth(), query);
		if (top() === page) page.results = remember(results);
	});
}

// --- navigation ------------------------------------------------------------

function show(page: Page, replace = false) {
	if (replace) stack = [page];
	else stack.push(page);
	publishScreen();
	switch (page.kind) {
		case 'home':
			return void loadHome(page);
		case 'list':
			return void loadMore(page);
		case 'series':
			return void loadSeries(page);
		case 'detail':
			return void loadDetail(page);
	}
}

function open(id: string) {
	const entry = known.get(id);
	if (!entry) return;
	if (entry.Type === 'Series') return show({ kind: 'series', series: entry });
	if (entry.IsFolder || entry.Type === 'BoxSet' || entry.Type === 'CollectionFolder') {
		return show({ kind: 'list', parent: entry, items: [], loading: false });
	}
	if (entry.Type === 'Season' && entry.SeriesId) {
		const series = known.get(entry.SeriesId) ?? { Id: entry.SeriesId, Name: entry.SeriesName ?? '', Type: 'Series' };
		return show({ kind: 'series', series });
	}
	return show({ kind: 'detail', item: entry, full: false });
}

function navigate(target: string) {
	section = target;
	if (target === 'home') return show({ kind: 'home' }, true);
	const lib = libs?.find((entry) => entry.Id === target);
	if (lib) show({ kind: 'list', parent: lib, items: [], loading: false }, true);
}

function back() {
	if (stack.length > 1) stack.pop();
	publishScreen();
}

// Applies a changed item (watched, favorite) everywhere it is shown.
function updateItem(id: string, change: (entry: Item) => void) {
	const touched = new Set<Item>();
	const visit = (entry: Item | null | undefined) => {
		if (entry && entry.Id === id && !touched.has(entry)) {
			touched.add(entry);
			change(entry);
		}
	};
	visit(known.get(id));
	for (const page of stack) {
		if (page.kind === 'home') {
			page.nextUp?.forEach(visit);
			page.shelves?.forEach((shelf) => shelf.items.forEach(visit));
		} else if (page.kind === 'list') page.items.forEach(visit);
		else if (page.kind === 'series') {
			visit(page.series);
			page.episodes?.forEach(visit);
		} else if (page.kind === 'detail') visit(page.item);
		else page.results?.forEach(visit);
	}
	dashboardItems.forEach(visit);
}

async function togglePlayed(id: string) {
	const entry = known.get(id);
	const played = !entry?.UserData?.Played;
	try {
		await setPlayed(auth(), id, played);
		updateItem(id, (target) => {
			target.UserData = { ...target.UserData, Played: played, PlayedPercentage: undefined };
		});
		const page = top();
		if (page.kind === 'series') void loadSeries(page);
	} catch (err) {
		if (await handleExpired(err)) return;
		log('error', `marking ${id} failed: ${describe(err)}`);
	}
	publishScreen();
	publishDashboard();
}

async function toggleFavorite(id: string) {
	const entry = known.get(id);
	const favorite = !entry?.UserData?.IsFavorite;
	try {
		await setFavorite(auth(), id, favorite);
		updateItem(id, (target) => {
			target.UserData = { ...target.UserData, IsFavorite: favorite };
		});
	} catch (err) {
		if (await handleExpired(err)) return;
		log('error', `favorite ${id} failed: ${describe(err)}`);
	}
	publishScreen();
}

// --- sign-in ---------------------------------------------------------------

async function checkServer() {
	server = {};
	publishScreen();
	try {
		server = { name: (await serverName()) ?? '' };
	} catch (err) {
		log('error', `server ${SERVER_HOST} unreachable: ${describe(err)}`);
		server = { name: null };
	}
	publishScreen();
}

async function submitSignIn() {
	if (signingIn) return;
	const username = form.username.trim();
	if (!username) {
		signInError = 'Enter your username.';
		publishScreen();
		return;
	}
	signingIn = true;
	signInError = undefined;
	publishScreen();
	try {
		const deviceId = await currentDeviceId();
		const result = await authenticate(username, form.password, deviceId);
		await signIn({ userId: result.userId, userName: result.userName, token: result.token, deviceId });
		form = { username: '', password: '' };
		startSignedIn();
	} catch (err) {
		signInError =
			err instanceof ApiError && (err.status === 401 || err.status === 400)
				? 'Wrong username or password.'
				: err instanceof ApiError
					? `Signing in failed (${err.status}).`
					: `Couldn't reach ${SERVER_HOST}.`;
		log('error', `sign-in failed: ${describe(err)}`);
	} finally {
		signingIn = false;
	}
	publishScreen();
}

async function resetSession() {
	await signOut();
	libs = undefined;
	known.clear();
	failed.clear();
	dashboardItems = [];
	stack = [{ kind: 'home' }];
	section = 'home';
}

async function onSignOut() {
	const current = currentSession();
	await resetSession();
	signInError = undefined;
	publishScreen();
	publishDashboard();
	if (current) logout(current).catch((err) => log('warn', `logout: ${describe(err)}`));
	if (server.name === undefined) void checkServer();
}

/** Loads the libraries for the sidebar and the home page. */
function startSignedIn() {
	stack = [{ kind: 'home' }];
	section = 'home';
	signInError = undefined;
	show(top(), true);
	void ensureLibraries()
		.then(() => publishScreen())
		.catch(async (err) => {
			if (!(await handleExpired(err))) log('error', `libraries failed: ${describe(err)}`);
		});
	if (server.name === undefined) {
		serverName()
			.then((name) => {
				server = { name: name ?? '' };
				publishScreen();
			})
			.catch(() => undefined);
	}
}

// --- events --------------------------------------------------------------

let typingTimer: ReturnType<typeof setTimeout> | undefined;

function textOf(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function routeUiEvent(eventId: string, value: unknown) {
	switch (eventId) {
		case 'signInUsername':
			form.username = textOf(value);
			return;
		case 'signInPassword':
			form.password = textOf(value);
			return;
		case 'signInUsernameDone':
			form.username = textOf(value);
			// Enter on the name field signs in right away for an account without a password.
			if (form.password) void submitSignIn();
			return;
		case 'signInPasswordDone':
			form.password = textOf(value);
			return void submitSignIn();
		case 'signInSubmit':
			return void submitSignIn();
		case 'retryServer':
			return void checkServer();
	}
	if (!isSignedIn()) return;
	switch (eventId) {
		case 'typing': {
			// Results follow the typing after a short pause, Enter searches at once.
			clearTimeout(typingTimer);
			const text = textOf(value).trim();
			if (text.length >= 2) typingTimer = setTimeout(() => void runSearch(text), 600);
			return;
		}
		case 'search':
			clearTimeout(typingTimer);
			return void runSearch(textOf(value).trim());
		case 'retrySearch': {
			const page = top();
			return page.kind === 'search' ? void runSearch(page.query) : undefined;
		}
		case 'signOut':
			return void onSignOut();
		case 'back':
			return back();
		case 'more':
		case 'retryList': {
			const page = top();
			if (page.kind === 'list') void loadMore(page);
			return;
		}
		case 'retrySeries': {
			const page = top();
			if (page.kind === 'series') void loadSeries(page);
			return;
		}
		case 'reloadHome': {
			const page = top();
			if (page.kind === 'home') void loadHome(page);
			return;
		}
	}
	const [kind, id] = splitEvent(eventId);
	if (!id) return;
	if (kind === 'nav') return navigate(id);
	if (kind === 'open') return open(id);
	if (kind === 'togglePlayed') return void togglePlayed(id);
	if (kind === 'toggleFavorite') return void toggleFavorite(id);
}

function splitEvent(eventId: string): [string, string | undefined] {
	const at = eventId.indexOf(':');
	return at < 0 ? [eventId, undefined] : [eventId.slice(0, at), eventId.slice(at + 1)];
}

// --- playback ------------------------------------------------------------

// One play session per item while it plays, so every quality tier of it
// shares the server's transcode job, and a new item stops the last one's.
let playing: (PlayReport & { startedAt: number }) | undefined;
const PLAY_SESSION_TTL = 6 * 60 * 60 * 1000;

function playSessionFor(itemId: string): { id: string; isNew: boolean } {
	if (playing && playing.itemId === itemId && Date.now() - playing.startedAt < PLAY_SESSION_TTL) {
		return { id: playing.playSessionId, isNew: false };
	}
	const previous = playing;
	if (previous) {
		const current = currentSession();
		if (current) stopEncoding(current, previous.playSessionId).catch(() => undefined);
	}
	return { id: crypto.randomUUID().replace(/-/g, ''), isNew: true };
}

async function resolveStream(params: {
	sessionId: string;
	maxHeight?: number;
	codecs?: ('h264' | 'vp9' | 'av1' | 'hevc')[];
}): Promise<ResolvedStream> {
	const current = currentSession();
	if (!current) throw new Error('Sign in to Emby first.');
	const { itemId, fromStart } = parseSession(params.sessionId);
	let entry: Item;
	try {
		entry = await item(current, itemId);
	} catch (err) {
		await handleExpired(err);
		throw err;
	}
	remember([entry]);
	const source = entry.MediaSources?.[0];
	if (!source) throw new Error(`${entry.Name} has no playable file.`);
	const session = playSessionFor(entry.Id);
	const { stream, transcoding } = planStream(entry, source, current, {
		maxHeight: params.maxHeight,
		codecs: params.codecs,
		playSessionId: session.id
	});
	if (session.isNew) {
		playing = {
			itemId: entry.Id,
			mediaSourceId: source.Id,
			playSessionId: session.id,
			transcoding,
			startedAt: Date.now()
		};
		reportStart(current, playing).catch((err) => log('warn', `playback report: ${describe(err)}`));
	}
	log('info', `${entry.Id}: ${transcoding ? 'HLS' : 'direct'} at ${params.maxHeight ?? 'full'}p`);
	const startPosition = fromStart ? undefined : await resumeFrom(entry);
	return startPosition === undefined ? stream : { ...stream, startPosition };
}

// --- watch progress --------------------------------------------------------

/** A session id that plays an item from the beginning, past its saved position. */
const FROM_START = ':start';
const TICKS_PER_SECOND = 10_000_000;

function parseSession(sessionId: string): { itemId: string; fromStart: boolean } {
	return sessionId.endsWith(FROM_START)
		? { itemId: sessionId.slice(0, -FROM_START.length), fromStart: true }
		: { itemId: sessionId, fromStart: false };
}

// Emby keeps the position (UserData.PlaybackPositionTicks). What the player
// reported in this run wins, since the server may not have it yet when an
// item is reopened right away.
const reported = new ProgressStore();

async function resumeFrom(entry: Item): Promise<number | undefined> {
	const local = await reported.get(entry.Id);
	if (local) return local.watched ? undefined : resumePosition(local.position, local.duration);
	// Not Played: a rewatch in progress keeps it, and finishing resets the ticks to 0.
	const ticks = entry.UserData?.PlaybackPositionTicks;
	const duration = (entry.RunTimeTicks ?? 0) / TICKS_PER_SECOND;
	return ticks ? resumePosition(ticks / TICKS_PER_SECOND, duration) : undefined;
}

/** The player's position goes to the server's session reports, which keep the resume point. */
async function onPlaybackProgress(progress: PlaybackProgress) {
	const { itemId } = parseSession(progress.sessionId);
	await reported.record({ ...progress, sessionId: itemId });
	const current = currentSession();
	if (!current) return;
	const ticks = Math.round(
		(progress.state === 'ended' ? progress.duration : progress.position) * TICKS_PER_SECOND
	);
	const report: PlayReport =
		playing?.itemId === itemId
			? playing
			: { itemId, playSessionId: crypto.randomUUID().replace(/-/g, ''), transcoding: false };
	try {
		if (progress.state === 'playing' || progress.state === 'paused') {
			await reportProgress(current, report, ticks, progress.state === 'paused');
			return;
		}
		if (playing === report) playing = undefined;
		await reportStopped(current, report, ticks);
		if (report.transcoding) stopEncoding(current, report.playSessionId).catch(() => undefined);
	} catch (err) {
		log('warn', `progress report for ${itemId} failed: ${describe(err)}`);
		return;
	}
	// The stop moved the resume point (or finished the item): show it.
	updateItem(itemId, (target) => {
		const runtime = target.RunTimeTicks ?? 0;
		const watched = progress.state === 'ended' || (runtime > 0 && ticks / runtime >= 0.9);
		target.UserData = {
			...target.UserData,
			Played: watched || target.UserData?.Played,
			PlaybackPositionTicks: watched ? 0 : ticks,
			PlayedPercentage: watched || !runtime ? undefined : (ticks / runtime) * 100
		};
	});
	publishScreen();
}

/** The video ended: it is watched, and an episode goes on with the next one. */
async function resolveNext(params: { sessionId: string; context?: string }) {
	const current = currentSession();
	if (!current) return {};
	params = { ...params, sessionId: parseSession(params.sessionId).itemId };
	const entry = known.get(params.sessionId);
	const ticks = entry?.RunTimeTicks ?? 0;
	if (playing?.itemId === params.sessionId) {
		const report = playing;
		playing = undefined;
		reportStopped(current, report, ticks).catch(() => undefined);
		if (report.transcoding) stopEncoding(current, report.playSessionId).catch(() => undefined);
	}
	try {
		await setPlayed(current, params.sessionId, true);
		updateItem(params.sessionId, (target) => {
			target.UserData = { ...target.UserData, Played: true, PlayedPercentage: undefined };
		});
		publishScreen();
	} catch (err) {
		log('warn', `marking ${params.sessionId} watched failed: ${describe(err)}`);
	}
	const seriesId = params.context?.startsWith('series:') ? params.context.slice(7) : undefined;
	if (!seriesId) return {};
	try {
		const list = remember(await episodes(current, seriesId));
		const index = list.findIndex((episode) => episode.Id === params.sessionId);
		const next = index >= 0 ? list[index + 1] : undefined;
		return next ? { sessionId: next.Id } : {};
	} catch (err) {
		log('warn', `next episode of ${seriesId} failed: ${describe(err)}`);
		return {};
	}
}

// --- protocol ------------------------------------------------------------

let activated = false;

const app = defineApp(() => ({
	async onActivate() {
		activated = true;
		await loadSession();
		if (isSignedIn()) startSignedIn();
		else {
			publishScreen();
			publishDashboard();
			void checkServer();
		}
	},

	onLocale() {
		if (activated) publishScreen();
	},

	// Next up and the newest additions change as things are watched and added.
	onRefreshDashboard() {
		if (!activated || !isSignedIn()) return;
		const page = top();
		void loadHome(page.kind === 'home' ? page : { kind: 'home' });
	},

	onUiEvent(event) {
		if (event.screenId === SCREEN_ID) routeUiEvent(event.eventId, event.value);
	},

	resolveStream,
	resolveNext,
	onPlaybackProgress
}));
