// Watch progress the player reports (host/playbackProgress), and where to
// resume from. pivi itself keeps no history, so the app does: the latest
// position of each session seen in this run, and, for services without a
// progress API of their own, a file in the storage volume.
import type { PlaybackProgress } from '@pivi/sdk/protocol';
import { hasStorage, readJson, storagePath, writeJson } from '@pivi/sdk/storage';

/** Too little watched to be worth resuming, in seconds. */
const MIN_RESUME_SECONDS = 30;
/** Past this share of the duration a video counts as watched. */
const WATCHED_FRACTION = 0.92;
/** Or once fewer than this many seconds are left (end credits). */
const WATCHED_REMAINING_SECONDS = 30;

/** Whether a position counts as having watched the whole thing. */
export function isWatched(position: number, duration: number): boolean {
	if (!(duration > 0)) return false;
	return position >= duration * WATCHED_FRACTION || duration - position <= WATCHED_REMAINING_SECONDS;
}

/**
 * The `startPosition` for a saved position, or undefined to start at 0: when
 * barely anything was watched, or all of it. `duration` 0 means unknown.
 */
export function resumePosition(position: number | undefined, duration: number): number | undefined {
	if (position === undefined || !Number.isFinite(position)) return undefined;
	if (position < MIN_RESUME_SECONDS || isWatched(position, duration)) return undefined;
	return Math.floor(position);
}

/** One session's position. */
export type SavedProgress = {
	position: number;
	duration: number;
	watched: boolean;
	/** Milliseconds since the epoch. */
	updatedAt: number;
};

type ProgressFile = Record<string, SavedProgress>;

/**
 * Positions per session id. With a file name, kept in the storage volume (the
 * `storage` permission; without it, or without a file, they last until the
 * app restarts). Keeps the newest `limit` entries.
 */
export class ProgressStore {
	private entries: ProgressFile | undefined;
	private loading: Promise<ProgressFile> | undefined;
	private saving: Promise<void> = Promise.resolve();

	constructor(
		private readonly file?: string,
		private readonly limit = 500
	) {}

	private load(): Promise<ProgressFile> {
		if (this.entries) return Promise.resolve(this.entries);
		this.loading ??= (async () => {
			const stored =
				this.file && hasStorage() ? await readJson<ProgressFile>(storagePath(this.file)) : undefined;
			this.entries = stored && typeof stored === 'object' ? stored : {};
			return this.entries;
		})();
		return this.loading;
	}

	async get(sessionId: string): Promise<SavedProgress | undefined> {
		return (await this.load())[sessionId];
	}

	/** Where to resume a session, see resumePosition. Undefined when unknown or watched. */
	async startPosition(sessionId: string): Promise<number | undefined> {
		const entry = await this.get(sessionId);
		if (!entry || entry.watched) return undefined;
		return resumePosition(entry.position, entry.duration);
	}

	/** Saved sessions, most recently played first. */
	async recent(): Promise<[string, SavedProgress][]> {
		return Object.entries(await this.load()).sort(([, a], [, b]) => b.updatedAt - a.updatedAt);
	}

	/** Saves a report from the player. */
	record({ sessionId, position, duration, state }: PlaybackProgress): Promise<SavedProgress> {
		return this.set(sessionId, {
			position,
			duration,
			watched: state === 'ended' || isWatched(position, duration)
		});
	}

	async set(sessionId: string, entry: Omit<SavedProgress, 'updatedAt'>): Promise<SavedProgress> {
		const entries = await this.load();
		const saved = { ...entry, updatedAt: Date.now() };
		entries[sessionId] = saved;
		// By age, not key order: integer-like ids don't keep insertion order.
		const byAge = Object.entries(entries).sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
		for (const [id] of byAge.slice(0, Math.max(0, byAge.length - this.limit))) delete entries[id];
		await this.persist();
		return saved;
	}

	async delete(sessionId: string): Promise<void> {
		const entries = await this.load();
		if (!(sessionId in entries)) return;
		delete entries[sessionId];
		await this.persist();
	}

	// One write after the other, so an older snapshot never lands last.
	private persist(): Promise<void> {
		if (!this.file || !hasStorage()) return Promise.resolve();
		const path = storagePath(this.file);
		const snapshot = { ...this.entries };
		this.saving = this.saving.then(() => writeJson(path, snapshot)).catch(() => {});
		return this.saving;
	}
}
