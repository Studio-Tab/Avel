import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';

const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);
const hostOf = (address: string): string | null => (URL.canParse(address) ? new URL(address).host : null);

function fromThisSite(req: Request): boolean {
	// Every current browser says where a request comes from, and a page can not change it. «same-site» is another
	// subdomain: not this site either.
	const site = req.get('sec-fetch-site');
	if (site) return site === 'same-origin' || site === 'none';
	// older browsers (iPhones before iOS 16.4), and any browser on plain http, only send the page's address
	const origin = req.get('origin');
	if (origin) {
		const host = hostOf(origin);
		return host !== null && (host === req.get('host') || host === hostOf(config.appUrl));
	}
	// not a browser: it has no visitor's cookies to abuse
	return true;
}

/**
 * Refuses a change (POST, PATCH, …) that another website's page sends with a visitor's browser (CSRF). The cookies are
 * SameSite already; this is the second lock, and it covers what needs no cookie too (SMS codes, reviews, signing in).
 */
export function sameSiteOnly(req: Request, res: Response, next: NextFunction): void {
	if (READ_ONLY.has(req.method) || fromThisSite(req)) return next();
	res.status(403).json({ message: 'این درخواست از سایت دیگری فرستاده شده و پذیرفته نشد.' });
}

/** Text PostgreSQL can not store: a zero byte, or half of an emoji. No keyboard makes these. */
const isBroken = (text: string): boolean => text.includes('\0') || /\p{Surrogate}/u.test(text);

function hasBrokenText(value: unknown): boolean {
	// a list, not recursion: a body of a hundred thousand nested brackets must not overflow the stack
	const waiting: unknown[] = [value];
	while (waiting.length) {
		const item = waiting.pop();
		if (typeof item === 'string') {
			if (isBroken(item)) return true;
		} else if (typeof item === 'object' && item !== null) {
			for (const [key, inner] of Object.entries(item)) {
				if (isBroken(key)) return true;
				waiting.push(inner);
			}
		}
	}
	return false;
}

/** Refuses text the database can not store (before, each was an internal error, on some forty routes). */
export function cleanTextOnly(req: Request, res: Response, next: NextFunction): void {
	if (/%00/.test(req.originalUrl) || hasBrokenText(req.query) || hasBrokenText(req.body)) {
		res.status(400).json({ message: 'در درخواست کاراکتر نامعتبری هست.' });
		return;
	}
	next();
}
