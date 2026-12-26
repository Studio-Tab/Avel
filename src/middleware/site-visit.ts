import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { config } from '../config.js';
import { clientKey } from '../lib/rate-limit.js';

// Counts one unique visitor per day for the public pages (from the café template).

export function todayKey(date: Date = new Date()): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Public pages only (café site + reservation), not the admin panel or API. (The games page was left out before.)
export const TRACKED_PAGE = /^\/(menu|feedback|games|reserve(\/(payment|invoice|profile|track))?)?\/?$/;

function visitorHash(req: Request): string {
	// req.ip already respects `trust proxy`. The old code read X-Forwarded-For directly,
	// so anyone could inflate the counter by sending a fake header.
	const raw = `${req.ip || 'unknown'}|${req.get('user-agent') || 'unknown'}|${config.adminJwtSecret}`;
	return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Different visitors counted for one address in a day. Everyone on the café's Wi-Fi shares one, so it is generous; but a
 * browser name is easy to make up, and without a ceiling one computer could write any number of «visitors» into the
 * statistics (and the database).
 */
export const VISITORS_PER_ADDRESS = 500;
let seenOn = '';
/** Today's visitors by address: also spares the database a write for every further page of the same visitor. */
const seen = new Map<string, Set<string>>();

function isNewToday(address: string, hash: string, today: string): boolean {
	if (today !== seenOn) {
		seen.clear();
		seenOn = today;
	}
	const visitors = seen.get(address) ?? new Set<string>();
	if (visitors.has(hash) || visitors.size >= VISITORS_PER_ADDRESS) return false;
	visitors.add(hash);
	seen.set(address, visitors);
	return true;
}

export function trackSiteVisit(req: Request, _res: Response, next: NextFunction): void {
	if (req.method !== 'GET' || !TRACKED_PAGE.test(req.path)) return next();
	const visitDate = todayKey();
	const hash = visitorHash(req);
	const address = clientKey(req);
	if (!isNewToday(address, hash, visitDate)) return next();
	prisma.siteVisit
		.upsert({
			where: { visitDate_visitorHash: { visitDate, visitorHash: hash } },
			update: {},
			create: { visitDate, visitorHash: hash, page: req.path.slice(0, 255) },
		})
		.catch((error: unknown) => {
			// not written: counted again on their next page
			seen.get(address)?.delete(hash);
			console.error('ثبت بازدید ناموفق بود:', error instanceof Error ? error.message : error);
		});
	next();
}
