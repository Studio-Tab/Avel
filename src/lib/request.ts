import type { Request } from 'express';
import type { AdminUser, User } from '@prisma/client';
import { createHttpError } from './http-error.js';

/**
 * A single query-string value. Express parses `?a=1&a=2` into an array and `?a[b]=1` into an object;
 * neither is a valid value for any of our parameters, so both count as missing.
 */
export function queryString(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

/** The signed-in customer. Only valid behind `requireUser`. */
export function currentUser(req: Request): User {
	if (!req.user) throw createHttpError(401, 'لطفاً وارد حساب شوید.');
	return req.user;
}

/** The signed-in admin. Only valid behind `requireAdmin`. */
export function currentAdmin(req: Request): AdminUser {
	if (!req.admin) throw createHttpError(401, 'ورود ادمین لازم است.');
	return req.admin;
}

/** The largest number an id column holds; a larger one was an internal error instead of «not found». */
const ID_MAX = 2_147_483_647;

/** A row's id (1, 2, …) from an address or a body, or null. */
export function parseId(value: unknown): number | null {
	if (typeof value !== 'number' && typeof value !== 'string') return null;
	const id = Number(value);
	return Number.isInteger(id) && id > 0 && id <= ID_MAX ? id : null;
}

/** `?limit=&offset=` of the panel's lists: always whole numbers within reason, whatever was sent. */
export function listPage(query: Request['query']): { take: number; skip: number } {
	const whole = (value: unknown, fallback: number) => Math.trunc(Number(queryString(value)) || fallback);
	return { take: Math.min(Math.max(whole(query.limit, 100), 1), 200), skip: Math.min(Math.max(whole(query.offset, 0), 0), 1_000_000) };
}
