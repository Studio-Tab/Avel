import rateLimit, { type Options, type RateLimitRequestHandler } from 'express-rate-limit';
import type { Request } from 'express';
import { isIPv6 } from 'node:net';
import { config } from '../config.js';

/**
 * Who a limit counts. An IPv6 visitor owns billions of addresses (their whole /56 or /64) and can use a new one for
 * every request, so the network part is what counts; counted by the full address, no limit ever stopped them.
 */
export function clientKey(req: Pick<Request, 'ip'>): string {
	const ip = (req.ip ?? 'unknown').replace(/%.*$/, '');
	const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
	if (v4) return v4[1];
	if (!isIPv6(ip)) return ip;
	const [head, tail] = ip.split('::');
	const left = head ? head.split(':') : [];
	const right = tail ? tail.split(':') : [];
	const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
	const [a, b, c, d] = groups.map((group) => Number.parseInt(group, 16));
	// 56 bits: three groups and the first half of the fourth
	return `${[a, b, c, d & 0xff00].map((group) => group.toString(16)).join(':')}::/56`;
}

/** express-rate-limit with the two things every limit here shares: who is counted, and off in the automated tests. */
export function limit(options: Partial<Options>): RateLimitRequestHandler {
	return rateLimit({
		// in the tests all requests come from one address; the test of the limits themselves switches them on
		skip: () => config.isTest && process.env.TEST_RATE_LIMITS !== '1',
		keyGenerator: clientKey,
		...options,
	});
}
