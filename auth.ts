// The signed-in account (user id, name and access token) and this TV's device
// id, kept in the storage volume so they are per profile and survive
// restarts. Nothing else about the account is stored, everything personal is
// asked of the server when shown.
import { randomUUID } from 'node:crypto';
import { readJson, removeFile, storagePath, writeJson } from '@pivi/sdk/storage';
import type { Auth } from './api';

const SESSION_FILE = storagePath('emby-auth.json');
const DEVICE_FILE = storagePath('emby-device.json');

export type Session = Auth & { userName: string };

let session: Session | undefined;
let deviceId: string | undefined;

async function safely(run: () => Promise<void>) {
	try {
		await run();
	} catch (err) {
		// Without storage the session just doesn't survive a restart.
		console.error(`[warn] storage: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Emby keeps one session per device id, and signing in again with the same
 * id replaces it instead of piling up devices on the server.
 */
export async function currentDeviceId(): Promise<string> {
	if (deviceId) return deviceId;
	try {
		const saved = await readJson<{ deviceId?: unknown }>(DEVICE_FILE);
		if (typeof saved?.deviceId === 'string' && saved.deviceId) deviceId = saved.deviceId;
	} catch {
		// A fresh id below.
	}
	if (!deviceId) {
		deviceId = `pivi-${randomUUID()}`;
		const id = deviceId;
		await safely(() => writeJson(DEVICE_FILE, { deviceId: id }));
	}
	return deviceId;
}

/** Restores the profile's session, call before anything checks isSignedIn. */
export async function loadSession() {
	session = undefined;
	try {
		const parsed = await readJson<Partial<Session>>(SESSION_FILE);
		if (
			typeof parsed?.token === 'string' &&
			typeof parsed.userId === 'string' &&
			typeof parsed.deviceId === 'string'
		) {
			session = {
				token: parsed.token,
				userId: parsed.userId,
				deviceId: parsed.deviceId,
				userName: typeof parsed.userName === 'string' ? parsed.userName : ''
			};
			deviceId ??= parsed.deviceId;
		}
	} catch {
		session = undefined;
	}
}

export function isSignedIn(): boolean {
	return !!session;
}

export function currentSession(): Session | undefined {
	return session;
}

export async function signIn(next: Session) {
	session = next;
	await safely(() => writeJson(SESSION_FILE, next));
}

export async function signOut() {
	session = undefined;
	await safely(() => removeFile(SESSION_FILE));
}
