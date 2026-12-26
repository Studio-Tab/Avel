import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { CookieOptions, Response } from 'express';
import type { AdminRole } from '@prisma/client';
import { config } from '../config.js';
import { endSession, isEnded } from './ended-sessions.js';

export interface UserTokenPayload {
	sub: string;
	phone: string;
	ver: number;
	type: 'user';
}

export interface GuestTokenPayload {
	phone: string;
	reservationId: string;
	trackingCode: string;
	type: 'guest';
}

export interface AdminTokenPayload {
	sub: string;
	username: string;
	role: AdminRole;
	ver: number;
	type: 'admin';
}

/** A browser this admin has signed in with before (see the login limits in auth.routes.ts). Opens nothing by itself. */
interface DeviceTokenPayload {
	username: string;
	jti: string;
	type: 'device';
}

type TokenType = 'user' | 'guest' | 'admin' | 'device';
type CookieName = 'adminToken' | 'guestToken' | 'userToken' | 'adminDevice';

// Every token has an id of its own: two sessions that start in the same second would otherwise be the same text,
// and signing out of one would end the other.

export function signUserToken(user: { id: string; phone: string; tokenVersion?: number | null }): string {
	const payload: UserTokenPayload = { sub: user.id, phone: user.phone, ver: user.tokenVersion ?? 0, type: 'user' };
	return jwt.sign(payload, config.jwtSecret, { expiresIn: '30d', jwtid: randomUUID() });
}

export function signGuestToken(payload: Omit<GuestTokenPayload, 'type'>): string {
	return jwt.sign({ ...payload, type: 'guest' }, config.jwtSecret, { expiresIn: '2h', jwtid: randomUUID() });
}

export function signAdminToken(admin: { id: string; username: string; role: AdminRole; tokenVersion?: number | null }): string {
	const payload: AdminTokenPayload = { sub: admin.id, username: admin.username, role: admin.role, ver: admin.tokenVersion ?? 0, type: 'admin' };
	return jwt.sign(payload, config.adminJwtSecret, { expiresIn: '12h', jwtid: randomUUID() });
}

export function signDeviceToken(username: string): string {
	return jwt.sign({ username, type: 'device' }, config.adminJwtSecret, { expiresIn: '365d', jwtid: randomUUID() });
}

function verifyTyped<T extends { type: TokenType }>(token: string, secret: string, expectedType: T['type']): T {
	const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
	if (typeof payload !== 'object' || payload === null || (payload as { type?: unknown }).type !== expectedType) {
		throw new Error('نوع توکن نامعتبر است.');
	}
	if (isEnded(token)) throw new Error('از این نشست خارج شده‌اند.');
	return payload as unknown as T;
}

export function verifyUserToken(token: string): UserTokenPayload {
	return verifyTyped<UserTokenPayload>(token, config.jwtSecret, 'user');
}

export function verifyAdminToken(token: string): AdminTokenPayload {
	return verifyTyped<AdminTokenPayload>(token, config.adminJwtSecret, 'admin');
}

export function verifyGuestToken(token: string): GuestTokenPayload {
	return verifyTyped<GuestTokenPayload>(token, config.jwtSecret, 'guest');
}

/** The device's id if this browser has signed in as `username` before, else null. */
export function knownDevice(token: unknown, username: string): string | null {
	if (typeof token !== 'string') return null;
	try {
		const payload = verifyTyped<DeviceTokenPayload>(token, config.adminJwtSecret, 'device');
		return payload.username === username ? payload.jti : null;
	} catch {
		return null;
	}
}

/** Signs out on the server too: from now on this token is refused, wherever a copy of it is. */
export function endToken(token: unknown, type: 'admin' | 'guest'): void {
	if (typeof token !== 'string') return;
	try {
		const payload: unknown = type === 'admin' ? verifyAdminToken(token) : verifyGuestToken(token);
		endSession(token, (payload as { exp: number }).exp);
	} catch {
		// not valid (any more): nothing to end
	}
}

const COOKIE_MAX_AGE: Record<CookieName, number> = {
	adminToken: 12 * 60 * 60 * 1000,
	guestToken: 2 * 60 * 60 * 1000,
	userToken: 30 * 24 * 60 * 60 * 1000,
	adminDevice: 365 * 24 * 60 * 60 * 1000,
};

function cookieOptions(name: CookieName): CookieOptions {
	return {
		httpOnly: true,
		sameSite: name === 'adminToken' || name === 'adminDevice' ? 'strict' : 'lax',
		secure: config.isProd,
		path: name === 'adminDevice' ? '/api/admin/login' : '/',
	};
}

export function setCookie(res: Response, name: CookieName, token: string): void {
	res.cookie(name, token, { ...cookieOptions(name), maxAge: COOKIE_MAX_AGE[name] });
}

export function clearCookie(res: Response, name: CookieName): void {
	res.clearCookie(name, cookieOptions(name));
}
