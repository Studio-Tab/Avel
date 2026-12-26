import { createHash } from 'node:crypto';

// Sessions ended by «خروج». Signing out used to only take the cookie away: a copy of it kept working until it ran out.
// Only this one session ends; the same account signed in on another device (the counter's computer) stays signed in.
// Kept in memory: a restart forgets the list, which then matters for at most the 12 hours an admin's token lives.

const ended = new Map<string, number>();
const idOf = (token: string) => createHash('sha256').update(token).digest('base64');

/** Call only with a token that was checked, or anybody could fill the list. `expiresAt` is the token's `exp` (seconds). */
export function endSession(token: string, expiresAt: number): void {
	const now = Date.now() / 1000;
	for (const [id, exp] of ended) if (exp <= now) ended.delete(id);
	ended.set(idOf(token), expiresAt);
}

export const isEnded = (token: string): boolean => ended.has(idOf(token));
