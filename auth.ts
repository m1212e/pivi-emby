// Sign-in with the account's name and password, kept in the storage volume so
// the session is per profile and survives restarts. Nothing else about the
// account is stored, everything personal is asked of the server when shown.
import { readFile, rm, writeFile } from 'node:fs/promises';
import { storagePath } from '@pivi/sdk/storage';

const FILE = storagePath('emby-auth.json');

export type Session = {
	userId: string;
	userName: string;
	accessToken: string;
};

let session: Session | undefined;

async function save(next: Session | undefined) {
	session = next;
	try {
		if (next) await writeFile(FILE, JSON.stringify(next));
		else await rm(FILE, { force: true });
	} catch {
		// Without storage the session just doesn't survive a restart.
	}
}

/** Restores the profile's session, call before anything checks isSignedIn. */
export async function loadSession() {
	try {
		const parsed = JSON.parse(await readFile(FILE, 'utf8')) as Session;
		if (typeof parsed.accessToken === 'string' && typeof parsed.userId === 'string') {
			session = parsed;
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

export async function signIn(userId: string, userName: string, accessToken: string) {
	await save({ userId, userName, accessToken });
}

export async function signOut() {
	await save(undefined);
}
