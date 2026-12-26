// End-to-end API tests against a real PostgreSQL database.
//
//   TEST_DATABASE_URL="postgresql://user:pass@localhost:5432/roof_test" npm test
//
// The database is WIPED before the run, so it must be a separate database whose
// name contains "test". Without TEST_DATABASE_URL these tests are skipped.
// Same clock as production (src/timezone.ts): dates and working hours are Tehran local time.
process.env.TZ = 'Asia/Tehran';

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { CafeTable, PrismaClient, ReservationStatus } from '@prisma/client';
import sharp from 'sharp';
import { BRAND } from '../src/brand.js';

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = !TEST_DB
	? 'TEST_DATABASE_URL is not set'
	: !/test/i.test(new URL(TEST_DB).pathname)
		? 'TEST_DATABASE_URL must point to a *test* database'
		: false;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS = path.join(__dirname, '..', 'uploads', 'products');

let server: Server | undefined;
let base = '';
let prisma: PrismaClient;
const smsLog: string[] = [];
/** The fake Zarinpal: what it was asked, and answers prepared for one authority («verify.json A123»). */
const gateway = { calls: [] as Record<string, unknown>[], answers: new Map<string, object | string>() };

interface ApiResponse {
	status: number;
	/** Parsed JSON body; shapes vary per endpoint, so tests read it loosely. */
	json: any;
	text: string;
	headers: Headers;
}

type Client = ReturnType<typeof client>;

// ─── tiny HTTP client with its own cookie jar ─────────────────────────────────
function client() {
	const jar = new Map<string, string>();
	async function call(method: string, url: string, body?: unknown, { form }: { form?: FormData } = {}): Promise<ApiResponse> {
		const headers: Record<string, string> = {};
		if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
		let payload: RequestInit['body'];
		if (form) payload = form;
		else if (body !== undefined) {
			headers['content-type'] = 'application/json';
			payload = typeof body === 'string' ? body : JSON.stringify(body);
		}
		const res = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
		for (const cookie of res.headers.getSetCookie?.() || []) {
			const [pair] = cookie.split(';');
			const [name, ...rest] = pair.split('=');
			const value = rest.join('=');
			if (value) jar.set(name, value);
			else jar.delete(name);
		}
		const text = await res.text();
		let json = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			/* not JSON */
		}
		return { status: res.status, json, text, headers: res.headers };
	}
	return {
		get: (url: string) => call('GET', url),
		post: (url: string, body?: unknown, opts?: { form?: FormData }) => call('POST', url, body, opts),
		put: (url: string, body?: unknown) => call('PUT', url, body),
		patch: (url: string, body?: unknown) => call('PATCH', url, body),
		del: (url: string) => call('DELETE', url),
		jar,
	};
}

async function login(username: string, password: string): Promise<Client> {
	const c = client();
	const res = await c.post('/api/admin/login', { username, password });
	assert.equal(res.status, 200, `login ${username}: ${res.text}`);
	return c;
}

function tehranDate(offsetDays: number): string {
	const d = new Date(Date.now() + offsetDays * 86400000);
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** Uploads a photo from the panel and returns its temp-….webp name. */
async function uploadPhoto(admin: Client): Promise<string> {
	const form = new FormData();
	form.append('image', await jpegFile(), 'photo.jpg');
	const res = await admin.post('/api/admin/upload', undefined, { form });
	assert.equal(res.status, 200, res.text);
	return res.json.filename;
}

const uploadedFiles = () => (fs.existsSync(UPLOADS) ? fs.readdirSync(UPLOADS) : []);

/** A real photo: uploads are decoded and re-encoded as WebP, so a bare JPEG header is no longer enough. */
async function jpegFile(width = 1600, height = 1200) {
	const bytes = await sharp({ create: { width, height, channels: 3, background: '#a65' } }).jpeg().toBuffer();
	return new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' });
}

function lastOtp(phone: string): string | undefined {
	const line = [...smsLog].reverse().find((l) => l.includes('[OTP]') && l.includes(phone));
	return line?.match(/:\s*(\d{6})\s*$/)?.[1];
}

const customers = new Map<string, Client>();

/** A customer signed in with an SMS code: a hold needs a verified phone. One sign-in per number (codes are one a minute). */
async function customer(phone: string, name = 'مشتری'): Promise<Client> {
	const known = customers.get(phone);
	if (known) return known;
	const c = client();
	const sent = await c.post('/api/otp/send', { phone, purpose: 'LOGIN' });
	assert.equal(sent.status, 200, `otp ${phone}: ${sent.text}`);
	const verified = await c.post('/api/otp/verify', { phone, code: lastOtp(phone), purpose: 'LOGIN', name });
	assert.equal(verified.status, 200, `verify ${phone}: ${verified.text}`);
	customers.set(phone, c);
	return c;
}

describe('Roof API (integration)', { skip }, () => {
	let dev: Client;
	const tables: Record<'a' | 'b' | 'c', CafeTable> = {} as Record<'a' | 'b' | 'c', CafeTable>;
	let cafeTypeId: number;

	before(async () => {
		process.env.NODE_ENV = 'test';
		process.env.DATABASE_URL = TEST_DB;
		process.env.SMS_MODE = 'console';
		process.env.ZARINPAL_MERCHANT_ID = 'test-merchant';
		process.env.PAYMENT_MODE = 'sandbox';
		// Fake Zarinpal: only requests to the gateway are intercepted, everything else goes through.
		const realFetch = globalThis.fetch;
		globalThis.fetch = async (url: string | URL | Request, options?: RequestInit) => {
			const target = String(url);
			if (!target.includes('zarinpal.com')) return realFetch(url, options);
			const body = JSON.parse(String(options?.body));
			if (target.endsWith('/request.json')) {
				gateway.calls.push({ url: 'request.json', ...body });
				return new Response(JSON.stringify({ data: { code: 100, authority: `A${Date.now()}${Math.floor(Math.random() * 1e6)}` } }));
			}
			gateway.calls.push({ url: target.split('/').pop()!, ...body });
			const planned = gateway.answers.get(`${target.split('/').pop()} ${body.authority}`);
			if (planned === 'down') throw new Error('network');
			if (planned) return new Response(typeof planned === 'string' ? planned : JSON.stringify(planned));
			if (target.endsWith('/inquiry.json')) return new Response(JSON.stringify({ data: { code: 100, status: 'IN_BANK' }, errors: [] }));
			// verify: authorities starting with "BAD" fail, everything else succeeds
			const ok = !String(body.authority).startsWith('BAD');
			return new Response(JSON.stringify({ data: ok ? { code: 100, ref_id: 987654 } : { code: -51 }, errors: ok ? [] : { code: -51 } }));
		};
		const originalLog = console.log;
		console.log = (...args) => {
			const line = args.join(' ');
			if (line.includes('[MOCK SMS]')) smsLog.push(line);
			else if (process.env.TEST_VERBOSE) originalLog(...args);
		};
		console.error = () => {};
		console.warn = () => {};

		({ prisma } = await import('../src/lib/prisma.js'));
		const { app } = await import('../src/app.js');
		const bcrypt = (await import('bcryptjs')).default;

		const rows = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
		await prisma.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);

		for (const [key, value] of Object.entries({ pricePerGuest: 100000, decorationPrice: 50000, holdMinutes: 10, minLeadMinutes: 120 })) {
			await prisma.setting.create({ data: { key, value: String(value) } });
		}
		for (let day = 0; day <= 6; day++) await prisma.workingHour.create({ data: { dayOfWeek: day, opensAt: '09:00', closesAt: '21:00' } });
		const tableBase = { zone: 'WINDOW', shape: 'SQUARE', x: 100, y: 100, minGuests: 1 } as const;
		tables.a = await prisma.cafeTable.create({ data: { ...tableBase, code: 'W1', displayNumber: '1', capacity: 2, maxGuests: 2 } });
		tables.b = await prisma.cafeTable.create({ data: { ...tableBase, code: 'W2', displayNumber: '2', capacity: 4, maxGuests: 4, x: 200 } });
		tables.c = await prisma.cafeTable.create({ data: { ...tableBase, code: 'W3', displayNumber: '3', capacity: 4, maxGuests: 4, x: 300 } });
		await prisma.tableConnection.create({
			data: { tableAId: [tables.b.id, tables.c.id].sort()[0], tableBId: [tables.b.id, tables.c.id].sort()[1] },
		});
		await prisma.adminUser.create({
			data: { username: 'dev', name: 'Dev', role: 'DEVELOPER', passwordHash: await bcrypt.hash('DevPass123', 10) },
		});
		// TRUNCATE also removed the menu types the migration creates
		cafeTypeId = (await prisma.menuType.create({ data: { name: 'کافه', sortOrder: 0 } })).id;

		const listening = await new Promise<Server>((resolve) => {
			const s = app.listen(0, '127.0.0.1', () => resolve(s));
		});
		server = listening;
		base = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
		dev = await login('dev', 'DevPass123');
	});

	after(async () => {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		await prisma?.$disconnect();
	});

	// ─── pages & server ──────────────────────────────────────────────────────────
	describe('pages', () => {
		test('every page has one clean URL; a trailing slash is the same page', async () => {
			const c = client();
			for (const path of ['/', '/menu', '/feedback', '/games', '/reserve', '/reserve/payment', '/reserve/invoice', '/reserve/profile', '/reserve/track', '/admin', '/admin/login']) {
				const res = await c.get(path);
				if (path === '/admin') {
					// nobody signed in: the login page, without downloading the panel first
					assert.equal(res.status, 302, path);
					assert.equal(res.headers.get('location'), '/admin/login');
					continue;
				}
				assert.equal(res.status, 200, path);
				assert.match(res.headers.get('content-type') ?? '', /text\/html/, path);
				assert.equal(res.headers.get('cache-control'), 'no-cache', `${path}: HTML is never cached`);
				assert.match(res.text, /<div id="root"/, path);
			}
			assert.equal((await c.get('/reserve/')).status, 200);
			assert.equal((await dev.get('/admin/')).status, 200);
		});

		test('old addresses redirect once (301) to the new URL and keep the query', async () => {
			const c = client();
			const cases: [string, string][] = [
				['/src/pages/about/about.html', '/'],
				['/about', '/'],
				['/src/pages/menu/menu.html?x=1', '/menu?x=1'],
				['/reserve/index.html', '/reserve'],
				['/reserve/payment.html?id=abc&status=ok', '/reserve/payment?id=abc&status=ok'],
				['/admin/login.html', '/admin/login'],
				['/admin.html', '/admin'],
				['/track.html', '/reserve/track'],
			];
			for (const [from, to] of cases) {
				const res = await c.get(from);
				assert.equal(res.status, 301, from);
				assert.equal(res.headers.get('location'), to, from);
				assert.equal((await dev.get(to)).status, 200, `${to} is a real page, not another redirect`);
			}
			// an unknown page: the 404 page with status 404 (before: a quiet redirect home, a «soft 404» for search engines)
			const missing = await c.get('/no-such-page');
			assert.equal(missing.status, 404);
			assert.match(missing.text, /noindex/);
			assert.match(missing.text, /صفحه پیدا نشد/);
		});

		test('search engines and phones: robots.txt, sitemap, manifest, icons and the tags in each page', async () => {
			const c = client();
			const robots = await c.get('/robots.txt');
			assert.equal(robots.status, 200);
			assert.match(robots.text, /Disallow: \/admin/);
			assert.match(robots.text, /Disallow: \/api\//);
			assert.doesNotMatch(robots.text, /Disallow: \/reserve/, 'a blocked page could not show its «noindex»');
			assert.match(robots.text, /Sitemap: http.+\/sitemap\.xml/);

			const sitemap = await c.get('/sitemap.xml');
			assert.equal(sitemap.status, 200);
			assert.match(sitemap.headers.get('content-type') ?? '', /xml/);
			for (const page of ['/menu', '/feedback', '/reserve', '/reserve/track']) assert.match(sitemap.text, new RegExp(`<loc>[^<]+${page}</loc>`), page);
			for (const page of ['/admin', '/reserve/payment', '/reserve/invoice']) assert.doesNotMatch(sitemap.text, new RegExp(`${page}</loc>`), page);

			const manifest = await c.get('/site.webmanifest');
			assert.equal(manifest.status, 200);
			assert.equal(manifest.json.dir, 'rtl');
			assert.ok(manifest.json.icons.length >= 2);
			for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png', '/apple-touch-icon.png', '/favicon.ico', '/og-image.png']) {
				const res = await fetch(`${base}${icon}`);
				assert.equal(res.status, 200, icon);
				assert.equal(res.headers.get('content-type'), 'image/png', icon);
				const bytes = new Uint8Array(await res.arrayBuffer());
				assert.deepEqual([...bytes.slice(1, 4)], [0x50, 0x4e, 0x47], `${icon} is a PNG`);
			}

			const home = await c.get('/');
			assert.match(home.text, /<link rel="canonical" href="http[^"]+\/"/);
			assert.match(home.text, /property="og:image"/);
			assert.match(home.text, /"@type":"CafeOrCoffeeShop"/);
			assert.match(home.text, /"openingHoursSpecification"/);
			assert.equal((home.text.match(/<meta name="description"/g) ?? []).length, 1, 'one description');
			assert.match(home.text, /"alternateName":\["آول"/, 'the name as people type it');
			for (const page of ['/', '/menu', '/feedback', '/reserve', '/reserve/profile', '/reserve/track']) {
				const { text } = await c.get(page);
				assert.equal((text.match(/<title>/g) ?? []).length, 1, page);
				const title = text.match(/<title>([^<]+)</)?.[1];
				assert.ok(text.includes(`property="og:title" content="${title}"`), `${page}: the tab and the shared link have one title`);
				assert.match(text, /rel="canonical"/, page);
				if (page !== '/') assert.match(text, /"@type":"BreadcrumbList"/, page);
			}
			const payment = await c.get('/reserve/payment');
			assert.match(payment.text, /<meta name="robots" content="noindex, follow"/);
			assert.doesNotMatch(payment.text, /rel="canonical"/);
		});

		test('the About page reads the working hours of the panel; the games page counts as a visit', async () => {
			const res = await client().get('/api/working-hours');
			assert.equal(res.status, 200);
			assert.equal(res.json.days.length, 7);
			assert.deepEqual(res.json.days[0], { dayOfWeek: 0, opensAt: '09:00', closesAt: '21:00', isClosed: false });
			const { TRACKED_PAGE } = await import('../src/middleware/site-visit.js');
			for (const page of ['/', '/menu', '/feedback', '/games', '/reserve', '/reserve/track']) assert.ok(TRACKED_PAGE.test(page), page);
			for (const page of ['/admin', '/api/menu-types', '/uploads/products/x.webp']) assert.ok(!TRACKED_PAGE.test(page), page);
		});

		test('the menu in every form a search engine or an assistant reads: structured data, sitemap photos, llms.txt', async () => {
			const category = await prisma.category.create({ data: { name: 'سئو', menuTypeId: cafeTypeId } });
			const product = { description: 'با شیر\n# نه تیتر', image: 'placeholder.png', categoryId: category.id };
			await prisma.product.create({ data: { ...product, name: 'لاته </script> $&', price: 95000 } });
			await prisma.product.create({ data: { ...product, name: 'بی‌قیمت', price: 0, isAvailable: false } });
			try {
				const { publicMenu } = await import('../src/services/site-data.service.js');
				const { withSeo } = await import('../src/web/seo.js');
				const page = await withSeo('<html><head><title>x</title></head><body></body></html>', '/menu', await publicMenu());
				assert.equal((page.match(/<\/head>/g) ?? []).length, 1);
				const json = page.match(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"Menu".*?)<\/script>/)?.[1] ?? '';
				const [latte, free] = JSON.parse(json).hasMenuSection.find((s: { name: string }) => s.name === 'سئو').hasMenuItem;
				assert.equal(latte.name, 'لاته </script> $&');
				assert.equal(latte.offers.price, 950000, 'toman → rial');
				assert.equal(free.offers, undefined, 'a price not filled in yet is not «free»');

				const llms = await client().get('/llms.txt');
				assert.match(llms.headers.get('content-type') ?? '', /text\/plain/);
				assert.match(llms.text, /^# کافه/);
				assert.match(llms.text, /- لاته <\/script> \$&: 95,000 تومان\. با شیر # نه تیتر\n/);
				assert.match(llms.text, /- بی‌قیمت \(فعلاً ناموجود\)/);
				assert.equal((await client().get('/llm.txt')).headers.get('location'), '/llms.txt');
				assert.match((await client().get('/sitemap.xml')).text, /<loc>[^<]+\/menu<\/loc>\n\t\t<lastmod>/);
			} finally {
				await prisma.product.deleteMany({ where: { categoryId: category.id } });
				await prisma.category.delete({ where: { id: category.id } });
			}
		});

		test('admin pages are not indexed and CSP allows the Google map iframe only', async () => {
			const res = await client().get('/admin/login');
			assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
			const csp = res.headers.get('content-security-policy');
			assert.match(csp ?? '', /frame-src https:\/\/www\.google\.com/);
			assert.match(csp ?? '', /script-src 'self'/);
		});

		test('missing assets are a 404, not the home page', async () => {
			assert.equal((await client().get('/nope.png')).status, 404);
			assert.equal((await client().get('/api/nope')).status, 404);
		});

		test('broken JSON body is a 400', async () => {
			const res = await client().post('/api/reviews', '{bad json');
			assert.equal(res.status, 400);
		});
	});

	// ─── admin auth & roles ──────────────────────────────────────────────────────
	describe('admin accounts and roles', () => {
		let main: Client;
		let staff: Client;
		let mainId: string;

		test('login uses the username (case-insensitive) and rejects bad passwords', async () => {
			assert.equal((await client().post('/api/admin/login', { username: 'DEV', password: 'DevPass123' })).status, 200);
			assert.equal((await client().post('/api/admin/login', { username: 'dev', password: 'wrong-pass' })).status, 401);
			assert.equal((await client().post('/api/admin/login', { username: 'ghost', password: 'whatever1' })).status, 401);
			assert.equal((await client().post('/api/admin/login', { email: 'dev', password: 'x' })).status, 400);
		});

		test('developer creates café manager and staff accounts', async () => {
			const m = await dev.post('/api/admin/admins', { username: 'Manager', name: 'مدیر', role: 'MAIN', password: 'MainPass123' });
			assert.equal(m.status, 201, m.text);
			assert.equal(m.json.admin.username, 'manager');
			assert.equal(m.json.admin.passwordHash, undefined);
			mainId = m.json.admin.id;
			assert.equal(
				(await dev.post('/api/admin/admins', { username: 'staff', name: 'پرسنل', role: 'SECONDARY', password: 'StaffPass123' })).status,
				201,
			);
			assert.equal(
				(await dev.post('/api/admin/admins', { username: 'staff', name: 'x', role: 'SECONDARY', password: 'StaffPass123' })).status,
				409,
			);
			assert.equal(
				(await dev.post('/api/admin/admins', { username: 'a b', name: 'x', role: 'SECONDARY', password: 'StaffPass123' })).status,
				400,
			);
			main = await login('manager', 'MainPass123');
			staff = await login('staff', 'StaffPass123');
		});

		test('café manager cannot create or touch developer accounts', async () => {
			assert.equal(
				(await main.post('/api/admin/admins', { username: 'dev2', name: 'x', role: 'DEVELOPER', password: 'DevPass1234' })).status,
				403,
			);
			const devId = (await dev.get('/api/admin/me')).json.admin.id;
			assert.equal((await main.patch(`/api/admin/admins/${devId}`, { password: 'Hacked12345' })).status, 403);
			assert.equal((await main.del(`/api/admin/admins/${devId}`)).status, 403);
			assert.equal((await main.patch(`/api/admin/admins/${mainId}`, { role: 'DEVELOPER' })).status, 400); // own role
		});

		test('staff cannot reach manager-only areas', async () => {
			for (const url of ['/api/admin/admins', '/api/admin/dashboard', '/api/admin/settings', '/api/admin/reports/revenue']) {
				assert.equal((await staff.get(url)).status, url === '/api/admin/settings' ? 200 : 403, url);
			}
			assert.equal((await staff.patch('/api/admin/settings', { pricePerGuest: 1 })).status, 403);
		});

		test('deactivating an admin ends their open session immediately', async () => {
			const temp = await dev.post('/api/admin/admins', { username: 'temp', name: 'موقت', role: 'SECONDARY', password: 'TempPass123' });
			const tempClient = await login('temp', 'TempPass123');
			assert.equal((await tempClient.get('/api/admin/me')).status, 200);
			assert.equal((await dev.patch(`/api/admin/admins/${temp.json.admin.id}`, { isActive: false })).status, 200);
			assert.equal((await tempClient.get('/api/admin/me')).status, 401);
		});

		test('your own password: only with the current one; other sessions end, this one stays', async () => {
			const other = await login('manager', 'MainPass123');
			// before, the admin list changed your own password without the current one
			const viaList = await main.patch(`/api/admin/admins/${mainId}`, { password: 'MainPass456' });
			assert.equal(viaList.status, 400, viaList.text);
			const own = (body: object) => main.post('/api/admin/me/password', body);
			const wrong = await own({ currentPassword: 'not-it-123', newPassword: 'MainPass456' });
			assert.equal(wrong.status, 400, 'a wrong current password is a 400: a 401 would send the panel to the login page');
			assert.match(wrong.json.message, /رمز فعلی/);
			assert.equal((await own({ newPassword: 'MainPass456' })).status, 400, 'no current password');
			assert.equal((await own({ currentPassword: 'MainPass123', newPassword: 'short' })).status, 400);
			assert.equal((await own({ currentPassword: 'MainPass123', newPassword: 'x'.repeat(129) })).status, 400);
			assert.equal((await own({ currentPassword: 'MainPass123', newPassword: 'MainPass123' })).status, 400, 'the same password');
			assert.equal((await other.get('/api/admin/me')).status, 200, 'the refused attempts changed nothing');

			const ok = await own({ currentPassword: 'MainPass123', newPassword: 'MainPass456' });
			assert.equal(ok.status, 200, ok.text);
			assert.equal((await main.get('/api/admin/me')).status, 200, 'this session goes on');
			assert.equal((await other.get('/api/admin/me')).status, 401, 'the other one ends');
			assert.equal((await client().post('/api/admin/login', { username: 'manager', password: 'MainPass123' })).status, 401);
			await login('manager', 'MainPass456');
		});

		test('staff change their own password too; a manager can still reset it', async () => {
			const created = await dev.post('/api/admin/admins', { username: 'waiter', name: 'گارسون', role: 'SECONDARY', password: 'WaiterPass1' });
			assert.equal(created.status, 201, created.text);
			const waiter = await login('waiter', 'WaiterPass1');
			assert.equal((await waiter.patch(`/api/admin/admins/${created.json.admin.id}`, { password: 'WaiterPass2' })).status, 403, 'the list is for managers');
			const res = await waiter.post('/api/admin/me/password', { currentPassword: 'WaiterPass1', newPassword: 'WaiterPass2' });
			assert.equal(res.status, 200, res.text);
			assert.equal((await waiter.get('/api/admin/me')).status, 200);
			await login('waiter', 'WaiterPass2');
			// forgotten password: the manager sets a new one, and the open session ends
			assert.equal((await dev.patch(`/api/admin/admins/${created.json.admin.id}`, { password: 'WaiterPass3' })).status, 200);
			assert.equal((await waiter.get('/api/admin/me')).status, 401);
			await login('waiter', 'WaiterPass3');
		});

		test('the floor map is editable only by the developer', async () => {
			const id = tables.a.id;
			assert.equal((await staff.patch(`/api/admin/tables/${id}`, { isActive: false })).status, 403);
			assert.equal((await main.patch(`/api/admin/tables/${id}`, { x: 500 })).status, 403);
			assert.equal((await main.patch(`/api/admin/tables/${id}`, { isActive: false, x: 500 })).status, 403);
			assert.equal(
				(await main.post('/api/admin/tables', { zone: 'WINDOW', shape: 'ROUND', x: 1, y: 1, capacity: 2, maxGuests: 2 })).status,
				403,
			);
			assert.equal((await main.post('/api/admin/table-connections', { tableAId: tables.a.id, tableBId: tables.b.id })).status, 403);
			const toggled = await main.patch(`/api/admin/tables/${id}`, { isActive: false });
			assert.equal(toggled.status, 200);
			assert.equal(toggled.json.table.isActive, false);
			assert.equal((await main.patch(`/api/admin/tables/${id}`, { isActive: true })).status, 200);
		});

		test('developer table input is validated (no more 500 on unknown fields)', async () => {
			const created = await dev.post('/api/admin/tables', {
				zone: 'ROOF',
				shape: 'ROUND',
				x: '120',
				y: '80',
				capacity: '4',
				minGuests: '2',
				maxGuests: '4',
				image: 'ignored.png',
			});
			assert.equal(created.status, 201, created.text);
			assert.equal(created.json.table.capacity, 4);
			assert.match(created.json.table.code, /^R\d{3}$/);
			assert.equal((await dev.patch(`/api/admin/tables/${created.json.table.id}`, { minGuests: 9 })).status, 400);
			assert.equal((await dev.patch(`/api/admin/tables/${created.json.table.id}`, { zone: 'MARS' })).status, 400);
			assert.equal((await dev.patch(`/api/admin/tables/${created.json.table.id}`, { capacity: 'abc' })).status, 400);
			assert.equal((await dev.del(`/api/admin/tables/${created.json.table.id}`)).status, 200);
		});

		test('staff can manage the menu, but not its top-level types', async () => {
			const res = await staff.post('/api/admin/categories', { name: 'نوشیدنی سرد', menuTypeId: cafeTypeId });
			assert.equal(res.status, 201, res.text);
			assert.equal((await staff.del(`/api/admin/categories/${res.json.category.id}`)).status, 200);
			assert.equal((await staff.get('/api/admin/menu-types')).status, 200, 'staff can read types for the category form');
			assert.equal((await staff.post('/api/admin/menu-types', { name: 'قلیان' })).status, 403);
			assert.equal((await staff.patch(`/api/admin/menu-types/${cafeTypeId}`, { isActive: false })).status, 403);
			const addOn = await staff.post('/api/admin/addons', { name: 'سس', price: 1000 });
			assert.equal(addOn.status, 201, 'add-ons belong to the product side');
			assert.equal((await staff.del(`/api/admin/addons/${addOn.json.addOn.id}`)).status, 200);
		});
	});

	// ─── menu ────────────────────────────────────────────────────────────────────
	describe('menu', () => {
		let category: any;
		let product: any;

		test('menu types: created, renamed, ordered and hidden by the manager', async () => {
			assert.equal((await dev.post('/api/admin/menu-types', { name: '  ' })).status, 400);
			assert.equal((await dev.post('/api/admin/menu-types', { name: 'کافه' })).status, 409, 'names are unique');
			const hookah = await dev.post('/api/admin/menu-types', { name: ' قلیان ' });
			assert.equal(hookah.status, 201, hookah.text);
			assert.equal(hookah.json.menuType.name, 'قلیان');
			assert.equal(hookah.json.menuType.sortOrder, 1, 'a new type goes last');
			const hookahId = hookah.json.menuType.id;

			assert.deepEqual((await client().get('/api/menu-types')).json, [
				{ id: cafeTypeId, name: 'کافه' },
				{ id: hookahId, name: 'قلیان' },
			]);
			assert.equal((await dev.put('/api/admin/menu-types/order', { ids: [hookahId] })).status, 400, 'every type must be listed');
			assert.equal((await dev.put('/api/admin/menu-types/order', { ids: [hookahId, hookahId] })).status, 400);
			assert.equal((await dev.put('/api/admin/menu-types/order', { ids: [hookahId, cafeTypeId] })).status, 200);
			assert.deepEqual(
				(await client().get('/api/menu-types')).json.map((t: { id: number }) => t.id),
				[hookahId, cafeTypeId],
			);

			// a hidden type takes its categories and products off the public menu
			const cat = await dev.post('/api/admin/categories', { name: 'میوه‌ای', menuTypeId: hookahId });
			const prod = await dev.post('/api/admin/products', { name: 'دو سیب', price: 300000, categoryId: cat.json.category.id });
			assert.equal(prod.status, 201, prod.text);
			assert.equal((await dev.patch(`/api/admin/menu-types/${hookahId}`, { isActive: false, name: 'قلیان‌ها' })).status, 200);
			assert.deepEqual((await client().get('/api/menu-types')).json, [{ id: cafeTypeId, name: 'کافه' }]);
			assert.equal((await client().get('/api/categories')).json.length, 0);
			assert.equal((await client().get(`/api/products?categoryId=${cat.json.category.id}`)).json.length, 0);
			assert.equal((await client().get('/api/products')).json.length, 0);

			const blocked = await dev.del(`/api/admin/menu-types/${hookahId}`);
			assert.equal(blocked.status, 409, 'a type with categories is not deleted');
			assert.equal(blocked.json.categoryCount, 1);
			assert.equal((await dev.del(`/api/admin/categories/${cat.json.category.id}?withProducts=1`)).status, 200);
			assert.equal((await dev.del(`/api/admin/menu-types/${hookahId}`)).status, 200);
			assert.equal((await dev.del(`/api/admin/menu-types/${hookahId}`)).status, 404);
		});

		test('categories: create, validate, list publicly', async () => {
			assert.equal((await dev.post('/api/admin/categories', { name: 'قهوه', menuTypeId: 'bar' })).status, 400);
			assert.equal((await dev.post('/api/admin/categories', { name: 'قهوه', menuTypeId: 9999 })).status, 404);
			assert.equal((await dev.post('/api/admin/categories', { name: 'قهوه' })).status, 400);
			assert.equal((await dev.post('/api/admin/categories', { name: '  ', menuTypeId: cafeTypeId })).status, 400);
			const res = await dev.post('/api/admin/categories', { name: ' قهوه ', menuTypeId: cafeTypeId });
			assert.equal(res.status, 201);
			category = res.json.category;
			assert.equal(category.name, 'قهوه');
			const list = await client().get('/api/categories');
			assert.deepEqual(list.json, [{ id: category.id, name: 'قهوه', menuTypeId: cafeTypeId }]);
			const admin = await dev.get('/api/admin/categories');
			assert.equal(admin.json.categories[0].menuType.name, 'کافه');
		});

		test('upload checks the real file content, not just the mimetype', async () => {
			const filesBefore = uploadedFiles().length;
			const fake = new FormData();
			fake.append('image', new Blob(['<?php echo 1; ?>'], { type: 'image/jpeg' }), 'x.jpg');
			assert.equal((await dev.post('/api/admin/upload', undefined, { form: fake })).status, 400);
			const text = new FormData();
			text.append('image', new Blob(['hello'], { type: 'text/plain' }), 'x.txt');
			assert.equal((await dev.post('/api/admin/upload', undefined, { form: text })).status, 400);
			assert.equal((await client().post('/api/admin/upload', undefined, { form: new FormData() })).status, 401);
			// an SVG sent as a PNG never reaches the image decoder
			const svg = new FormData();
			svg.append('image', new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'], { type: 'image/png' }), 'x.png');
			assert.equal((await dev.post('/api/admin/upload', undefined, { form: svg })).status, 400);
			// a real JPEG header on a cut-off file
			const cut = new FormData();
			const whole = new Uint8Array(await (await jpegFile()).arrayBuffer());
			cut.append('image', new Blob([whole.subarray(0, whole.length >> 1)], { type: 'image/jpeg' }), 'x.jpg');
			const broken = await dev.post('/api/admin/upload', undefined, { form: cut });
			assert.equal(broken.status, 400);
			assert.match(broken.json.message, /خراب/);
			assert.equal(uploadedFiles().length, filesBefore, 'nothing is left on disk by refused files');
		});

		test('an upload is stored as WebP: upright, at most 1200 px, without the photo metadata', async () => {
			const before = new Set(uploadedFiles());
			// a sideways phone photo (EXIF orientation 6) with a GPS position
			const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#357' } })
				.jpeg()
				.withMetadata({ orientation: 6, exif: { IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '35/1 41/1 0/1' } } })
				.toBuffer();
			const form = new FormData();
			form.append('image', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), 'IMG_1234.JPG');
			const res = await dev.post('/api/admin/upload', undefined, { form });
			assert.equal(res.status, 200, res.text);
			assert.match(res.json.filename, /^temp-\d+-\d+\.webp$/);
			const added = uploadedFiles().filter((f) => !before.has(f));
			assert.deepEqual(added, [res.json.filename], 'only the WebP is written, never the original file');
			const meta = await sharp(path.join(UPLOADS, res.json.filename)).metadata();
			assert.deepEqual([meta.format, meta.width, meta.height, meta.exif], ['webp', 800, 1200, undefined]);
			const served = await client().get(`/uploads/products/${res.json.filename}`);
			assert.equal(served.status, 200);
			assert.equal(served.headers.get('content-type'), 'image/webp');
			fs.unlinkSync(path.join(UPLOADS, res.json.filename));

			// over 10 MB: refused before it is processed (random bytes do not compress)
			const big = new FormData();
			const bytes = new Uint8Array(10 * 1024 * 1024 + 1);
			bytes.set([0xff, 0xd8, 0xff]);
			big.append('image', new Blob([bytes], { type: 'image/jpeg' }), 'big.jpg');
			const tooBig = await dev.post('/api/admin/upload', undefined, { form: big });
			assert.equal(tooBig.status, 413);
			assert.match(tooBig.json.message, /۱۰ مگابایت/);
		});

		test('products: uploaded image is kept, bad input rejected', async () => {
			const form = new FormData();
			form.append('image', await jpegFile(), 'latte.jpg');
			const upload = await dev.post('/api/admin/upload', undefined, { form });
			assert.equal(upload.status, 200, upload.text);
			assert.match(upload.json.filename, /^temp-/);

			for (const bad of [
				{ name: 'x', price: 1, categoryId: category.id, image: '../../.env' },
				{ name: 'x', price: -1, categoryId: category.id },
				{ name: 'x', price: 1.5, categoryId: category.id },
				{ name: '', price: 1, categoryId: category.id },
				{ name: 'x', price: 1, categoryId: 9999 },
				{ name: 'x', price: 1, categoryId: category.id, image: 'temp-1700000000000-1.jpg' },
			]) {
				const res = await dev.post('/api/admin/products', bad);
				assert.ok([400, 404].includes(res.status), `${JSON.stringify(bad)} → ${res.status}`);
			}

			const res = await dev.post('/api/admin/products', {
				name: 'لاته',
				price: 95000,
				categoryId: category.id,
				image: upload.json.filename,
			});
			assert.equal(res.status, 201, res.text);
			product = res.json.product;
			// temp file is promoted so the stale-upload cleanup never deletes it
			assert.doesNotMatch(product.image, /^temp-/);
			assert.match(product.image, /\.webp$/);
			assert.ok(fs.existsSync(path.join(UPLOADS, product.image)));
			assert.equal((await client().get(`/uploads/products/${product.image}`)).status, 200);

			const pub = await client().get(`/api/products?categoryId=${category.id}`);
			assert.equal(pub.json.length, 1);
			assert.equal((await client().get('/api/products?categoryId=abc')).status, 400);
		});

		test("a product cannot point at another product's image", async () => {
			const res = await dev.post('/api/admin/products', { name: 'کپی', price: 1000, categoryId: category.id, image: product.image });
			assert.equal(res.status, 400);
			assert.equal(
				(await dev.patch(`/api/admin/products/${product.id}`, { image: product.image, price: 96000 })).status,
				200,
				'own image is fine',
			);
		});

		test('replacing a product image deletes the old file', async () => {
			const form = new FormData();
			form.append('image', await jpegFile(), 'new.jpg');
			const upload = await dev.post('/api/admin/upload', undefined, { form });
			const res = await dev.patch(`/api/admin/products/${product.id}`, { image: upload.json.filename, price: 99000 });
			assert.equal(res.status, 200, res.text);
			assert.equal(res.json.product.price, 99000);
			assert.ok(!fs.existsSync(path.join(UPLOADS, product.image)));
			product = res.json.product;

			// the small copy for the menu's cards: made when first asked for, gone with its photo
			const thumb = await fetch(`${base}/uploads/thumbs/${product.image}`);
			assert.equal(thumb.headers.get('content-type'), 'image/webp');
			assert.equal((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width, 320);
			for (const name of ['1700000000000-1.webp', '..%2F..%2Fpackage.json']) assert.equal((await fetch(`${base}/uploads/thumbs/${name}`)).status, 404, name);
		});

		test('a product that fails to save leaves no photo behind', async () => {
			const original = prisma.$transaction;
			const quiet = console.error;
			for (const save of [
				(image: string) => dev.post('/api/admin/products', { name: 'ناموفق', price: 1000, categoryId: category.id, image }),
				(image: string) => dev.patch(`/api/admin/products/${product.id}`, { image }),
			]) {
				const temp = await uploadPhoto(dev);
				// the database fails after the photo was taken out of temp-…
				(prisma as unknown as { $transaction: () => Promise<never> }).$transaction = async () => {
					throw new Error('database down');
				};
				console.error = () => {};
				try {
					assert.equal((await save(temp)).status, 500);
				} finally {
					prisma.$transaction = original;
					console.error = quiet;
				}
				assert.ok(!fs.existsSync(path.join(UPLOADS, temp)), 'temp file renamed');
				assert.ok(!fs.existsSync(path.join(UPLOADS, temp.slice('temp-'.length))), 'and the renamed file removed again');
			}
			assert.ok(fs.existsSync(path.join(UPLOADS, product.image)), "the product's own photo is untouched");
			assert.equal((await dev.get('/api/admin/products')).json.products.length, 1);
		});

		test('one upload saved twice at once: one product gets it, the other is asked to upload again', async () => {
			const temp = await uploadPhoto(dev);
			const saves = await Promise.all(
				['اول', 'دوم'].map((name) => dev.post('/api/admin/products', { name, price: 1000, categoryId: category.id, image: temp })),
			);
			assert.deepEqual(saves.map((r) => r.status).sort(), [201, 400], saves.map((r) => r.text).join(' | '));
			const created = saves.find((r) => r.status === 201)!.json.product;
			assert.ok(fs.existsSync(path.join(UPLOADS, created.image)));
			assert.equal((await dev.del(`/api/admin/products/${created.id}`)).status, 200);
			assert.ok(!fs.existsSync(path.join(UPLOADS, created.image)));
		});

		test('add-ons: one shared library, attached to any number of products', async () => {
			for (const bad of [{ name: '', price: 1 }, { name: 'x', price: -1 }, { name: 'x', price: 1.5 }, { name: 'x' }]) {
				assert.equal((await dev.post('/api/admin/addons', bad)).status, 400, JSON.stringify(bad));
			}
			const sauce = (await dev.post('/api/admin/addons', { name: 'سس فرانسوی', price: 25000 })).json.addOn;
			const cheese = (await dev.post('/api/admin/addons', { name: 'پنیر اضافه', price: 30000 })).json.addOn;
			const noOnion = await dev.post('/api/admin/addons', { name: 'بدون پیاز', price: 0 });
			assert.equal(noOnion.status, 201, 'a free add-on is allowed');

			assert.equal((await dev.patch(`/api/admin/products/${product.id}`, { addOnIds: [sauce.id, sauce.id] })).status, 400);
			assert.equal((await dev.patch(`/api/admin/products/${product.id}`, { addOnIds: [9999] })).status, 404);
			assert.equal((await dev.patch(`/api/admin/products/${product.id}`, { addOnIds: 'x' })).status, 400);
			const linked = await dev.patch(`/api/admin/products/${product.id}`, { addOnIds: [cheese.id, sauce.id] });
			assert.equal(linked.status, 200, linked.text);
			assert.deepEqual(linked.json.product.addOnIds, [cheese.id, sauce.id], 'the given order is kept');
			// the same add-on on a second product
			const pizza = await dev.post('/api/admin/products', { name: 'پیتزا', price: 400000, categoryId: category.id, addOnIds: [sauce.id] });
			assert.equal(pizza.status, 201, pizza.text);
			assert.deepEqual(pizza.json.product.addOnIds, [sauce.id]);

			const pub = (await client().get(`/api/products?categoryId=${category.id}`)).json;
			assert.deepEqual(pub.find((p: { id: number }) => p.id === product.id).addOns, [
				{ id: cheese.id, name: 'پنیر اضافه', price: 30000 },
				{ id: sauce.id, name: 'سس فرانسوی', price: 25000 },
			]);

			// editing other fields leaves the add-ons alone
			assert.deepEqual((await dev.patch(`/api/admin/products/${product.id}`, { price: 99000 })).json.product.addOnIds, [cheese.id, sauce.id]);

			// an inactive add-on stays attached but is not offered
			assert.equal((await dev.patch(`/api/admin/addons/${cheese.id}`, { isActive: false })).status, 200);
			const after = (await client().get(`/api/products?categoryId=${category.id}`)).json;
			assert.deepEqual(after.find((p: { id: number }) => p.id === product.id).addOns.map((a: { id: number }) => a.id), [sauce.id]);

			const list = (await dev.get('/api/admin/addons')).json.addOns;
			assert.equal(list.find((a: { id: number }) => a.id === sauce.id)._count.products, 2);

			// deleting an attached add-on needs confirmation, then detaches it everywhere
			const blocked = await dev.del(`/api/admin/addons/${sauce.id}`);
			assert.equal(blocked.status, 409);
			assert.equal(blocked.json.productCount, 2);
			assert.equal((await dev.del(`/api/admin/addons/${sauce.id}?force=1`)).status, 200);
			const products = (await dev.get('/api/admin/products')).json.products;
			assert.deepEqual(products.find((p: { id: number }) => p.id === product.id).addOnIds, [cheese.id]);
			assert.equal((await dev.del(`/api/admin/products/${pizza.json.product.id}`)).status, 200);
		});

		test('a category with products is only deleted after explicit confirmation', async () => {
			const res = await dev.del(`/api/admin/categories/${category.id}`);
			assert.equal(res.status, 409);
			assert.equal(res.json.productCount, 1);
			assert.equal((await dev.get('/api/admin/products')).json.products.length, 1);
			assert.equal((await dev.del(`/api/admin/categories/${category.id}?withProducts=1`)).status, 200);
			assert.equal((await dev.get('/api/admin/products')).json.products.length, 0);
			assert.ok(!fs.existsSync(path.join(UPLOADS, product.image)));
		});
	});

	// ─── reviews ─────────────────────────────────────────────────────────────────
	describe('reviews', () => {
		test('posted reviews stay hidden until approved', async () => {
			assert.equal((await client().post('/api/reviews', { text: 'x'.repeat(101) })).status, 400);
			assert.equal((await client().post('/api/reviews', { text: '   ' })).status, 400);
			const posted = await client().post('/api/reviews', { name: 'سارا', text: 'عالی بود' });
			assert.equal(posted.status, 201);
			assert.equal((await client().get('/api/reviews')).json.length, 0);
			const approved = await dev.patch(`/api/admin/reviews/${posted.json.id}`, { visible: true, reply: 'ممنون!' });
			assert.equal(approved.status, 200);
			assert.equal((await dev.patch(`/api/admin/reviews/${posted.json.id}`, { visible: 'yes' })).status, 400);
			const list = await client().get('/api/reviews?limit=30');
			assert.equal(list.json.total, 1);
			assert.equal(list.json.data[0].reply, 'ممنون!');
			// an empty reply removes it
			assert.equal((await dev.patch(`/api/admin/reviews/${posted.json.id}`, { reply: '' })).json.review.reply, null);
		});
	});

	// ─── regressions found during the merge ──────────────────────────────────────
	// ─── «انتخاب برای من» (recommender data, tags, inheritance) ─────────────────
	describe('recommender', () => {
		let main: Client;
		let staff: Client;
		let temp: any; // دما: گرم / سرد
		let caffeine: any; // کافئین: با / بدون
		let diet: any; // محدودیت (HARD): گیاهخوار / وگان
		let coffee: any; // category «قهوه» (DRINK) with «با کافئین» + «گرم»
		const opt = (group: any, label: string): number => group.options.find((o: any) => o.label === label).id;
		const productIn = (data: any, id: number) => data.products.find((p: any) => p.id === id);

		test('setup: accounts, the on/off switch and the status endpoint', async () => {
			for (const [username, role] of [
				['rec-main', 'MAIN'],
				['rec-staff', 'SECONDARY'],
			]) {
				const res = await dev.post('/api/admin/admins', { name: username, username, password: 'RecPass12345', role });
				assert.equal(res.status, 201, res.text);
			}
			main = await login('rec-main', 'RecPass12345');
			staff = await login('rec-staff', 'RecPass12345');

			assert.deepEqual((await client().get('/api/recommender')).json, { enabled: false }, 'off until the café switches it on');
			assert.deepEqual((await client().get('/api/recommender/status')).json, { enabled: false });
			assert.equal((await main.patch('/api/admin/settings', { recommenderEnabled: 'yes' })).status, 400, 'only true / false');
			assert.equal((await staff.patch('/api/admin/settings', { recommenderEnabled: true })).status, 403, 'a manager switch');
			assert.equal((await main.patch('/api/admin/settings', { recommenderEnabled: true })).status, 200);
			assert.equal((await main.get('/api/admin/settings')).json.settings.recommenderEnabled, '1');
			const empty = (await client().get('/api/recommender')).json;
			assert.equal(empty.enabled, true);
			assert.deepEqual((await client().get('/api/recommender/status')).json, { enabled: false }, 'no questions yet: the button stays hidden');
		});

		test('tag groups: only the manager defines them, input is validated', async () => {
			const base = { name: 'دما', question: 'گرم یا سرد؟', kinds: ['DRINK', 'DESSERT'], importance: 5, options: ['گرم', 'سرد'] };
			assert.equal((await staff.post('/api/admin/tag-groups', base)).status, 403);
			assert.equal((await staff.get('/api/admin/tag-groups')).status, 200, 'staff read them for the product form');
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, kinds: [] })).status, 400, 'at least one kind');
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, kinds: ['PIZZA'] })).status, 400);
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, importance: 6 })).status, 400);
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, question: ' ' })).status, 400);
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, key: 'Bad Key' })).status, 400);
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, options: ['گرم', 'گرم'] })).status, 400, 'no duplicate options');
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, strictness: 'MAYBE' })).status, 400);
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, ordered: 'yes' })).status, 400, 'a scale is true / false');

			const created = await main.post('/api/admin/tag-groups', { ...base, key: 'temp', questionByKind: { DESSERT: 'دسر گرم یا سرد؟', DRINK: '' } });
			assert.equal(created.status, 201, created.text);
			temp = created.json.group;
			assert.deepEqual(temp.options.map((o: any) => o.label), ['گرم', 'سرد']);
			assert.deepEqual(temp.questionByKind, { DESSERT: 'دسر گرم یا سرد؟' }, 'empty texts are dropped');
			assert.equal(temp.ordered, false, 'not a scale unless said so');
			const scale = await main.patch(`/api/admin/tag-groups/${temp.id}`, { ordered: true });
			assert.equal(scale.status, 200, scale.text);
			assert.equal(scale.json.group.ordered, true);
			assert.equal((await main.patch(`/api/admin/tag-groups/${temp.id}`, { ordered: false })).json.group.ordered, false);
			assert.equal((await main.post('/api/admin/tag-groups', { ...base, key: 'temp' })).status, 409, 'keys are unique');

			const caf = await main.post('/api/admin/tag-groups', { name: 'کافئین', question: 'کافئین داشته باشه؟', kinds: ['DRINK'], importance: 3, options: ['با کافئین', 'بدون'] });
			assert.equal(caf.status, 201, caf.text);
			caffeine = caf.json.group;
			// rename an option, add one, reorder, refuse duplicates
			const renamed = await main.patch(`/api/admin/tag-options/${opt(caffeine, 'بدون')}`, { label: 'بدون کافئین' });
			assert.equal(renamed.status, 200, renamed.text);
			assert.equal((await main.patch(`/api/admin/tag-options/${opt(caffeine, 'با کافئین')}`, { label: 'بدون کافئین' })).status, 409);
			const extra = await main.post(`/api/admin/tag-groups/${caffeine.id}/options`, { label: 'کم‌کافئین' });
			assert.equal(extra.status, 201, extra.text);
			caffeine = extra.json.group;
			const ids = caffeine.options.map((o: any) => o.id).reverse();
			assert.equal((await main.put(`/api/admin/tag-groups/${caffeine.id}/options/order`, { ids: ids.slice(1) })).status, 400);
			const reordered = await main.put(`/api/admin/tag-groups/${caffeine.id}/options/order`, { ids });
			assert.deepEqual(reordered.json.group.options.map((o: any) => o.label), ['کم‌کافئین', 'بدون کافئین', 'با کافئین']);
			assert.equal((await main.del(`/api/admin/tag-options/${opt(reordered.json.group, 'کم‌کافئین')}`)).status, 200, 'unused: deleted at once');
			caffeine = (await main.get('/api/admin/tag-groups')).json.groups.find((g: any) => g.id === caffeine.id);

			// the diet group (HARD) with the vegan → vegetarian rule, as the seed creates it
			diet = await prisma.tagGroup.create({
				data: {
					key: 'diet-test',
					name: 'محدودیت',
					question: 'محدودیت غذایی داری؟',
					kinds: ['DRINK', 'FOOD', 'DESSERT'],
					multi: true,
					strictness: 'HARD',
					options: { create: [{ label: 'گیاهخوار', key: 'vegetarian' }, { label: 'وگان', key: 'vegan', sortOrder: 1 }] },
				},
				include: { options: true },
			});
		});

		test('categories: kind and inherited tags (vegan also means vegetarian)', async () => {
			const res = await staff.post('/api/admin/categories', {
				name: 'قهوه',
				menuTypeId: cafeTypeId,
				kind: 'DRINK',
				tagOptionIds: [opt(caffeine, 'با کافئین'), opt(temp, 'گرم')],
			});
			assert.equal(res.status, 201, res.text);
			coffee = res.json.category;
			assert.equal(coffee.kind, 'DRINK');
			assert.deepEqual(coffee.tagOptionIds, [opt(temp, 'گرم'), opt(caffeine, 'با کافئین')].sort((a, b) => a - b));
			assert.equal((await staff.patch(`/api/admin/categories/${coffee.id}`, { kind: 'SNACK' })).status, 400);
			assert.equal((await staff.patch(`/api/admin/categories/${coffee.id}`, { tagOptionIds: [999999] })).status, 404);

			const salads = await staff.post('/api/admin/categories', { name: 'سالاد', menuTypeId: cafeTypeId, kind: 'FOOD' });
			const veganOnly = await staff.put(`/api/admin/categories/${salads.json.category.id}/tags`, { optionIds: [diet.options[1].id] });
			assert.equal(veganOnly.status, 200, veganOnly.text);
			const saved = (await staff.get('/api/admin/categories')).json.categories.find((c: any) => c.id === salads.json.category.id);
			assert.deepEqual(saved.tagOptionIds, diet.options.map((o: any) => o.id).sort((a: number, b: number) => a - b), 'vegan implies vegetarian');
			assert.equal((await staff.put(`/api/admin/categories/${salads.json.category.id}/kind`, { kind: null })).status, 200);
			assert.equal((await staff.put(`/api/admin/categories/${salads.json.category.id}/kind`, { kind: 'X' })).status, 400);
			assert.equal((await staff.del(`/api/admin/categories/${salads.json.category.id}`)).status, 200);
		});

		test('products inherit per group, override a group (even to none), and only the right ones are served', async () => {
			const mk = async (name: string, extra: Record<string, unknown> = {}, categoryId = coffee.id) => {
				const res = await staff.post('/api/admin/products', { name, price: 90000, categoryId, ...extra });
				assert.equal(res.status, 201, res.text);
				return res.json.product;
			};
			const latte = await mk('لاته');
			assert.deepEqual([latte.tagGroupIds, latte.tagOptionIds, latte.isAvailable], [[], [], true]);
			const decaf = await mk('دی‌کف', { tags: [{ groupId: caffeine.id, optionIds: [opt(caffeine, 'بدون کافئین')] }] });
			const unknownTemp = await mk('قهوه‌ی روز', { tags: [{ groupId: temp.id, optionIds: [] }] });
			const soldOut = await mk('موکا', { isAvailable: false });
			assert.equal(soldOut.isAvailable, false);
			assert.equal((await staff.post('/api/admin/products', { name: 'x', price: 1, categoryId: coffee.id, isAvailable: 'no' })).status, 400);
			assert.equal(
				(await staff.post('/api/admin/products', { name: 'x', price: 1, categoryId: coffee.id, tags: [{ groupId: temp.id, optionIds: [opt(caffeine, 'با کافئین')] }] })).status,
				400,
				'an option must belong to its group',
			);
			assert.equal(
				(await staff.post('/api/admin/products', { name: 'x', price: 1, categoryId: coffee.id, tags: [{ groupId: 999999, optionIds: [] }] })).status,
				404,
			);

			// a category without a kind and a hidden tab are never part of the recommender
			const noKind = await staff.post('/api/admin/categories', { name: 'قلیان‌ها', menuTypeId: cafeTypeId });
			const hookah = await mk('قلیان دوسیب', {}, noKind.json.category.id);
			const hiddenType = await main.post('/api/admin/menu-types', { name: 'مخفی' });
			await main.patch(`/api/admin/menu-types/${hiddenType.json.menuType.id}`, { isActive: false });
			const hiddenCat = await staff.post('/api/admin/categories', { name: 'نوشیدنی مخفی', menuTypeId: hiddenType.json.menuType.id, kind: 'DRINK' });
			const hidden = await mk('نوشیدنی مخفی', {}, hiddenCat.json.category.id);

			const data = (await client().get('/api/recommender')).json;
			assert.equal(data.enabled, true);
			const served = data.products.map((p: any) => p.id);
			for (const p of [soldOut, hookah, hidden]) assert.ok(!served.includes(p.id), `${p.name} is not served`);
			assert.deepEqual(productIn(data, latte.id).optionIds, [opt(temp, 'گرم'), opt(caffeine, 'با کافئین')].sort((a, b) => a - b), 'inherits everything');
			assert.deepEqual(productIn(data, decaf.id).optionIds, [opt(temp, 'گرم'), opt(caffeine, 'بدون کافئین')].sort((a, b) => a - b), 'own caffeine, inherited temperature');
			assert.deepEqual(productIn(data, unknownTemp.id).optionIds, [opt(caffeine, 'با کافئین')], 'temperature overridden to none');
			assert.deepEqual(productIn(data, unknownTemp.id).noneGroupIds, [temp.id], '«هیچ‌کدام» is served (a miss, not unknown)');
			assert.deepEqual(productIn(data, latte.id).noneGroupIds, []);
			assert.deepEqual(productIn(data, decaf.id).noneGroupIds, [], 'a group with an own option is not «هیچ‌کدام»');
			assert.equal(productIn(data, latte.id).kind, 'DRINK');
			assert.equal(data.groups.find((g: any) => g.id === temp.id).ordered, false, 'the scale flag is served');
			assert.equal(productIn(data, latte.id).categoryName, 'قهوه');
			assert.deepEqual(productIn(data, latte.id).addOns, []);
			assert.deepEqual((await client().get('/api/recommender/status')).json, { enabled: true });
			assert.equal(
				(await client().get(`/api/products?categoryId=${coffee.id}`)).json.find((p: any) => p.id === soldOut.id).isAvailable,
				false,
				'the menu still lists a sold-out product, marked',
			);

			// an inactive group disappears from the questions and from every product's tags
			await main.patch(`/api/admin/tag-groups/${caffeine.id}`, { isActive: false });
			const withoutCaffeine = (await client().get('/api/recommender')).json;
			assert.ok(!withoutCaffeine.groups.some((g: any) => g.id === caffeine.id));
			assert.deepEqual(productIn(withoutCaffeine, latte.id).optionIds, [opt(temp, 'گرم')]);
			await main.patch(`/api/admin/tag-groups/${caffeine.id}`, { isActive: true });

			// a product moved back to inheriting: PUT with no groups
			assert.equal((await staff.put(`/api/admin/products/${decaf.id}/tags`, { tags: [] })).status, 200);
			assert.deepEqual(productIn((await client().get('/api/recommender')).json, decaf.id).optionIds, productIn(data, latte.id).optionIds);
			assert.equal((await staff.put(`/api/admin/products/${decaf.id}/tags`, { tags: 'x' })).status, 400);

			// bulk: «سرد» on two products; the inherited «گرم» is kept (copied from the category first)
			const bulk = await staff.post('/api/admin/products/tags/bulk', { productIds: [latte.id, decaf.id], addOptionIds: [opt(temp, 'سرد')] });
			assert.equal(bulk.status, 200, bulk.text);
			assert.equal(bulk.json.count, 2);
			const afterBulk = (await client().get('/api/recommender')).json;
			assert.deepEqual(productIn(afterBulk, latte.id).optionIds, [opt(temp, 'گرم'), opt(temp, 'سرد'), opt(caffeine, 'با کافئین')].sort((a, b) => a - b));
			const removeHot = await staff.post('/api/admin/products/tags/bulk', { productIds: [latte.id], removeOptionIds: [opt(temp, 'گرم')] });
			assert.equal(removeHot.status, 200);
			assert.deepEqual(productIn((await client().get('/api/recommender')).json, latte.id).optionIds, [opt(temp, 'سرد'), opt(caffeine, 'با کافئین')].sort((a, b) => a - b));
			assert.equal((await staff.post('/api/admin/products/tags/bulk', { productIds: [], addOptionIds: [opt(temp, 'سرد')] })).status, 400);
			assert.equal((await staff.post('/api/admin/products/tags/bulk', { productIds: [latte.id] })).status, 400, 'nothing to change');
			assert.equal(
				(await staff.post('/api/admin/products/tags/bulk', { productIds: [latte.id], addOptionIds: [opt(temp, 'سرد')], removeOptionIds: [opt(temp, 'سرد')] })).status,
				400,
			);

			// coverage counts every product with a kind (sold-out and hidden ones too: they come back). Only the
			// hidden drink (no tags at all) misses the temperature: «قهوه‌ی روز» set it to «هیچ‌کدام», which is done
			const coverage = (await staff.get('/api/admin/tags/coverage')).json;
			const tempCoverage = coverage.groups.find((g: any) => g.id === temp.id);
			assert.deepEqual([tempCoverage.relevant, tempCoverage.tagged], [5, 4], JSON.stringify(tempCoverage));
			assert.ok(!coverage.incomplete.some((i: any) => i.productId === unknownTemp.id), '«هیچ‌کدام» is not missing');
			assert.deepEqual(coverage.incomplete.find((i: any) => i.productId === hidden.id)?.missingGroupIds, [temp.id, caffeine.id]);
			assert.ok(!coverage.incomplete.some((i: any) => i.productId === latte.id));
			assert.ok(coverage.withoutKind >= 1);
			assert.ok(!coverage.groups.some((g: any) => g.id === diet.id), 'restrictions are not counted as missing');

			// deleting an option or a group in use asks first
			const usedOption = await main.del(`/api/admin/tag-options/${opt(temp, 'سرد')}`);
			assert.equal(usedOption.status, 409);
			assert.equal(usedOption.json.productCount, 2);
			const usedGroup = await main.del(`/api/admin/tag-groups/${caffeine.id}`);
			assert.equal(usedGroup.status, 409);
			assert.ok(usedGroup.json.categoryCount >= 1);
			assert.equal((await staff.del(`/api/admin/tag-groups/${caffeine.id}?force=1`)).status, 403);
			assert.equal((await main.del(`/api/admin/tag-groups/${caffeine.id}?force=1`)).status, 200);
			const afterDelete = (await client().get('/api/recommender')).json;
			assert.deepEqual(productIn(afterDelete, latte.id).optionIds, [opt(temp, 'سرد')], 'its options left every product');

			// clean up what other suites count
			for (const p of [latte, decaf, unknownTemp, soldOut, hookah, hidden]) assert.equal((await staff.del(`/api/admin/products/${p.id}`)).status, 200);
			for (const c of [coffee.id, noKind.json.category.id, hiddenCat.json.category.id]) assert.equal((await staff.del(`/api/admin/categories/${c}`)).status, 200);
			assert.equal((await main.del(`/api/admin/menu-types/${hiddenType.json.menuType.id}`)).status, 200);
		});

		test('deleting an option does not quietly turn its products into «هیچ‌کدام»', async () => {
			const flavor = (
				await main.post('/api/admin/tag-groups', { name: 'طعم', question: 'چه طعمی؟', kinds: ['DRINK'], importance: 3, options: ['شکلاتی', 'کاراملی'] })
			).json.group;
			const drinks = (await staff.post('/api/admin/categories', { name: 'نوشیدنی‌ها', menuTypeId: cafeTypeId, kind: 'DRINK', tagOptionIds: [opt(temp, 'گرم')] })).json
				.category;
			const mk = async (name: string, tags: { groupId: number; optionIds: number[] }[]) => {
				const res = await staff.post('/api/admin/products', { name, price: 1000, categoryId: drinks.id, tags });
				assert.equal(res.status, 201, res.text);
				return res.json.product;
			};
			const mocha = await mk('موکا', [{ groupId: flavor.id, optionIds: [opt(flavor, 'شکلاتی')] }]);
			const both = await mk('دوطعم', [{ groupId: flavor.id, optionIds: [opt(flavor, 'شکلاتی'), opt(flavor, 'کاراملی')] }]);
			const plain = await mk('ساده', [{ groupId: flavor.id, optionIds: [] }]);
			const iced = await mk('آیس', [{ groupId: temp.id, optionIds: [opt(temp, 'سرد')] }]);

			assert.equal((await main.del(`/api/admin/tag-options/${opt(flavor, 'شکلاتی')}?force=1`)).status, 200);
			assert.equal((await main.del(`/api/admin/tag-options/${opt(temp, 'سرد')}?force=1`)).status, 200);
			const data = (await client().get('/api/recommender')).json;
			assert.deepEqual(productIn(data, mocha.id).noneGroupIds, [], 'its only flavour deleted: untagged, not «هیچ‌کدام»');
			const coverage = (await staff.get('/api/admin/tags/coverage')).json;
			assert.deepEqual(coverage.incomplete.find((i: any) => i.productId === mocha.id)?.missingGroupIds, [flavor.id], 'and listed as missing');
			assert.deepEqual(productIn(data, both.id).optionIds, [opt(temp, 'گرم'), opt(flavor, 'کاراملی')].sort((a, b) => a - b), 'keeps its other flavour');
			assert.deepEqual(productIn(data, plain.id).noneGroupIds, [flavor.id], 'a real «هیچ‌کدام» stays');
			assert.deepEqual(productIn(data, iced.id).optionIds, [], 'does not inherit «گرم» from its category');
			assert.deepEqual(productIn(data, iced.id).noneGroupIds, [temp.id], 'it stays apart from its category: «هیچ‌کدام»');

			for (const p of [mocha, both, plain, iced]) assert.equal((await staff.del(`/api/admin/products/${p.id}`)).status, 200);
			assert.equal((await staff.del(`/api/admin/categories/${drinks.id}`)).status, 200);
			assert.equal((await main.del(`/api/admin/tag-groups/${flavor.id}?force=1`)).status, 200);
		});

		test('group order is the manager\'s; the switch turns everything off again', async () => {
			const groups = (await main.get('/api/admin/tag-groups')).json.groups.map((g: any) => g.id);
			assert.equal((await main.put('/api/admin/tag-groups/order', { ids: groups.slice(1) })).status, 400);
			assert.equal((await staff.put('/api/admin/tag-groups/order', { ids: [...groups].reverse() })).status, 403);
			const reordered = await main.put('/api/admin/tag-groups/order', { ids: [...groups].reverse() });
			assert.deepEqual(reordered.json.groups.map((g: any) => g.id), [...groups].reverse());
			assert.equal((await main.patch('/api/admin/settings', { recommenderEnabled: false })).status, 200);
			assert.deepEqual((await client().get('/api/recommender')).json, { enabled: false }, 'served fresh, not from the cache');
			assert.deepEqual((await client().get('/api/recommender/status')).json, { enabled: false });
		});
	});

	// ─── games page (/games): switch, games, decks of the word games ────────────
	describe('games', () => {
		let main: Client;
		let staff: Client;
		const places = Array.from({ length: 12 }, (_, i) => `مکان ${i + 1}`);

		test('setup: off until switched on; manager only', async () => {
			for (const [username, role] of [
				['games-main', 'MAIN'],
				['games-staff', 'SECONDARY'],
			]) {
				assert.equal((await dev.post('/api/admin/admins', { name: username, username, password: 'GamePass12345', role })).status, 201);
			}
			main = await login('games-main', 'GamePass12345');
			staff = await login('games-staff', 'GamePass12345');
			assert.deepEqual((await client().get('/api/games')).json, { enabled: false });
			assert.deepEqual((await client().get('/api/games/status')).json, { enabled: false });
			assert.equal((await staff.get('/api/admin/games')).status, 403);
			assert.equal((await staff.post('/api/admin/game-decks', { name: 'x', games: [], cards: '' })).status, 403);
			assert.equal((await staff.patch('/api/admin/settings', { gamesEnabled: true })).status, 403);
			const overview = (await main.get('/api/admin/games')).json;
			assert.equal(overview.enabled, false);
			assert.deepEqual(
				overview.games.map((g: any) => [g.key, g.isActive, g.playable]),
				[
					['spy', true, false],
					['heads_up', true, false],
					['charades', true, false],
					['taboo', true, false],
					['tic_tac_toe', true, true],
					['connect_four', true, true],
					['dots', true, true],
					['mafia', true, true],
					['ludo', true, true],
					['chess', true, true],
					['backgammon', false, false],
					['checkers', true, true],
				],
				'every game but تخته نرد on by default; the word games need cards, the board games none',
			);
		});

		test('decks: validation, card lines with their line numbers', async () => {
			assert.equal((await main.post('/api/admin/game-decks', { name: ' ', games: ['spy'], cards: '' })).status, 400);
			assert.equal((await main.post('/api/admin/game-decks', { name: 'الف', games: ['poker'], cards: '' })).status, 400);
			assert.equal((await main.post('/api/admin/game-decks', { name: 'الف', games: ['dots'], cards: '' })).status, 400, 'board games draw no cards');
			assert.equal((await main.post('/api/admin/game-decks', { name: 'الف', games: [], cards: '' })).status, 400, 'a deck serves at least one game');
			assert.equal((await main.post('/api/admin/game-decks', { name: 'الف', games: ['spy'], cards: 42 })).status, 400);
			const bad = await main.post('/api/admin/game-decks', { name: 'الف', games: ['taboo'], cards: 'قهوه: فنجان\n: بی‌کلمه\nنان: نان' });
			assert.equal(bad.status, 400);
			assert.match(bad.json.message, /خط ۲/);
			assert.match(bad.json.message, /خط ۳/);
			assert.equal(await prisma.gameDeck.count(), 0, 'nothing saved');
		});

		test('a places deck makes «جاسوس» playable once the page is switched on', async () => {
			const created = await main.post('/api/admin/game-decks', { name: 'مکان‌ها', games: ['spy'], cards: [...places, 'مکان 1', 'مكان 1'].join('\n') });
			assert.equal(created.status, 201, created.text);
			assert.equal(created.json.duplicates, 2, 'the repeated lines (also typed with Arabic letters) are left out');
			assert.equal(created.json.decks[0].cardCount, 12);
			assert.equal((await main.post('/api/admin/game-decks', { name: 'مکان‌ها', games: ['spy'], cards: '' })).status, 409, 'deck names are unique');
			assert.equal(created.json.games.find((g: any) => g.key === 'spy').playable, true);
			assert.deepEqual((await client().get('/api/games')).json, { enabled: false }, 'still off');
			assert.equal((await main.patch('/api/admin/settings', { gamesEnabled: true })).status, 200);
			const data = (await client().get('/api/games')).json;
			assert.equal(data.enabled, true);
			assert.deepEqual(data.games, ['spy', 'tic_tac_toe', 'connect_four', 'dots', 'mafia', 'ludo', 'chess', 'checkers']);
			assert.equal(data.decks.length, 1);
			assert.equal(data.decks[0].cards.length, 12);
			assert.equal(data.decks[0].cards[0].forbidden, undefined, 'no empty forbidden lists on the wire');
			assert.deepEqual((await client().get('/api/games/status')).json, { enabled: true });
		});

		test('taboo: only cards with forbidden words count; editing keeps the ids of unchanged cards', async () => {
			const lines = Array.from({ length: 20 }, (_, i) => `کلمه ${i}: الف، ب`);
			const created = await main.post('/api/admin/game-decks', { name: 'ممنوعه', games: ['taboo', 'heads_up'], cards: [...lines, 'بی‌ممنوع'].join('\n') });
			assert.equal(created.status, 201, created.text);
			const deckId = created.json.deck.id;
			const taboo = created.json.games.find((g: any) => g.key === 'taboo');
			assert.equal(taboo.available, 20);
			assert.equal(taboo.playable, true);
			assert.equal(created.json.games.find((g: any) => g.key === 'heads_up').playable, false, '21 words < 30');
			const before = await prisma.gameCard.findMany({ where: { deckId }, orderBy: { sortOrder: 'asc' } });
			const edited = await main.patch(`/api/admin/game-decks/${deckId}`, { cards: ['کلمه 0: الف، ج', ...lines.slice(1), 'تازه: د'].join('\n') });
			assert.equal(edited.status, 200, edited.text);
			const after = await prisma.gameCard.findMany({ where: { deckId }, orderBy: { sortOrder: 'asc' } });
			assert.equal(after[0].id, before[0].id, 'same text, same id');
			assert.deepEqual(after[0].forbidden, ['الف', 'ج']);
			assert.ok(!after.some((c) => c.text === 'بی‌ممنوع'), 'removed');
			assert.equal(after[after.length - 1].text, 'تازه');
			const text = (await main.get(`/api/admin/game-decks/${deckId}`)).json.cards;
			assert.equal(text.split('\n')[0], 'کلمه 0: الف، ج', 'the editor gets the same line format back');
			const data = (await client().get('/api/games')).json;
			assert.deepEqual(data.games, ['spy', 'taboo', 'tic_tac_toe', 'connect_four', 'dots', 'mafia', 'ludo', 'chess', 'checkers']);
			assert.deepEqual(data.decks.find((d: any) => d.name === 'ممنوعه').games, ['taboo'], 'only the games the site shows');
		});

		test('games: on/off and order; an inactive deck stops counting', async () => {
			assert.equal((await main.patch('/api/admin/games/poker', { isActive: false })).status, 404);
			assert.equal((await main.patch('/api/admin/games/spy', { isActive: 'no' })).status, 400);
			const off = await main.patch('/api/admin/games/spy', { isActive: false });
			assert.equal(off.status, 200);
			assert.deepEqual((await client().get('/api/games')).json.games, ['taboo', 'tic_tac_toe', 'connect_four', 'dots', 'mafia', 'ludo', 'chess', 'checkers']);
			await main.patch('/api/admin/games/spy', { isActive: true });
			for (const key of ['tic_tac_toe', 'connect_four', 'dots', 'mafia', 'ludo', 'chess', 'checkers']) await main.patch(`/api/admin/games/${key}`, { isActive: false });
			assert.equal((await main.put('/api/admin/games/order', { keys: ['spy', 'taboo'] })).status, 400, 'every game, once');
			const order = ['taboo', 'charades', 'heads_up', 'spy', 'checkers', 'backgammon', 'chess', 'ludo', 'mafia', 'dots', 'connect_four', 'tic_tac_toe'];
			const ordered = await main.put('/api/admin/games/order', { keys: order });
			assert.equal(ordered.status, 200);
			assert.deepEqual(
				ordered.json.games.map((g: any) => g.key),
				order,
			);
			assert.deepEqual((await client().get('/api/games')).json.games, ['taboo', 'spy']);
			const spyDeck = (await prisma.gameDeck.findUnique({ where: { name: 'مکان‌ها' } }))!;
			await main.patch(`/api/admin/game-decks/${spyDeck.id}`, { isActive: false });
			assert.deepEqual((await client().get('/api/games')).json.games, ['taboo']);
		});

		test('deleting a deck removes its cards; switched off, the site gets nothing', async () => {
			const spyDeck = (await prisma.gameDeck.findUnique({ where: { name: 'مکان‌ها' } }))!;
			assert.equal((await main.del(`/api/admin/game-decks/${spyDeck.id}`)).status, 200);
			assert.equal((await main.del(`/api/admin/game-decks/${spyDeck.id}`)).status, 404);
			assert.equal(await prisma.gameCard.count({ where: { deckId: spyDeck.id } }), 0);
			assert.equal((await main.patch('/api/admin/settings', { gamesEnabled: false })).status, 200);
			assert.deepEqual((await client().get('/api/games')).json, { enabled: false });
			assert.deepEqual((await client().get('/api/games/status')).json, { enabled: false });
		});
	});

	describe('input validation regressions', () => {
		test('settings: unknown keys, negative cleaning buffer and min > max are refused', async () => {
			assert.equal((await dev.patch('/api/admin/settings', { cleaningBufferMinutes: -500 })).status, 400);
			assert.equal((await dev.patch('/api/admin/settings', { minLeadMinutes: 1.5 })).status, 400);
			assert.equal((await dev.patch('/api/admin/settings', { anything: '1' })).status, 400);
			assert.equal((await dev.patch('/api/admin/settings', { minDurationMinutes: 300, maxDurationMinutes: 240 })).status, 400);
			const ok = await dev.patch('/api/admin/settings', { cleaningBufferMinutes: 20, currencyLabel: 'تومان' });
			assert.equal(ok.status, 200);
			assert.equal(ok.json.settings.cleaningBufferMinutes, '20');
		});

		test('settings: an empty value is not 0, and errors name the field in Persian', async () => {
			// before: Number('') is 0, so an emptied «هزینه تزئین» switched decoration off without a word
			for (const value of ['', '  ', null, false, true, '1e3', '12.5', [], {}]) {
				const res = await dev.patch('/api/admin/settings', { decorationPrice: value });
				assert.equal(res.status, 400, `${JSON.stringify(value)}: ${res.text}`);
			}
			assert.equal(String((await dev.get('/api/admin/settings')).json.settings.decorationPrice), '50000');
			const bad = await dev.patch('/api/admin/settings', { pricePerGuest: 0 });
			assert.equal(bad.status, 400);
			assert.match(bad.json.message, /«قیمت هر نفر»/);
			assert.match(bad.json.message, /۱۰۰٬۰۰۰٬۰۰۰/, 'the bounds in Persian digits');
			assert.doesNotMatch(bad.json.message, /pricePerGuest/);
			assert.equal((await dev.patch('/api/admin/settings', { decorationPrice: ' 50000 ' })).status, 200, 'digits with spaces are fine');
		});

		test('a closure or new hours over paid bookings list those bookings for the staff', async () => {
			const day = tehranDate(20);
			const dow = new Date(`${day}T12:00:00+03:30`).getDay();
			const make = (trackingCode: string, start: string, end: string, tableId: string, status: ReservationStatus = 'CONFIRMED') =>
				prisma.reservation.create({
					data: {
						trackingCode,
						customerName: 'مهمان',
						customerPhone: '09120000031',
						guestCount: 2,
						startAt: new Date(`${day}T${start}:00+03:30`),
						endAt: new Date(`${day}T${end}:00+03:30`),
						durationMinutes: 60,
						status,
						pricePerGuest: 100000,
						totalAmount: 200000,
						paidAmount: status === 'CANCELLED' ? 0 : 200000,
						tables: { create: [{ tableId }] },
					},
				});
			const made = [
				await make('RSV-900000101', '10:00', '11:00', tables.a.id),
				await make('RSV-900000102', '18:00', '19:00', tables.b.id),
				await make('RSV-900000103', '18:00', '19:00', tables.c.id, 'CANCELLED'),
			];
			const mine = new Set(made.map((r) => r.trackingCode));
			// other tests book other days of the same weekday: only these three are looked at
			const codes = (res: { json: { affected: { trackingCode: string }[] } }) =>
				res.json.affected.map((r) => r.trackingCode).filter((code) => mine.has(code));
			const closure = async (body: object) => {
				const res = await dev.post('/api/admin/closures', { title: 'بررسی', date: day, ...body });
				assert.equal(res.status, 201, res.text);
				await dev.del(`/api/admin/closures/${res.json.closure.id}`);
				return res;
			};

			const evening = await closure({ startTime: '17:30', endTime: '24:00', tableId: tables.b.id });
			assert.deepEqual(codes(evening), ['RSV-900000102'], 'that table, those hours');
			assert.deepEqual(evening.json.affected[0].tables, ['2']);
			assert.equal(evening.json.affected[0].customerPhone, '09120000031');
			assert.deepEqual(codes(await closure({ startTime: '11:00', endTime: '12:00' })), [], 'ends exactly when the closure starts');
			assert.deepEqual(codes(await closure({ startTime: '18:00', endTime: '24:00', tableId: tables.a.id })), [], 'another table');
			assert.deepEqual(codes(await closure({ zone: 'ROOF' })), [], 'another hall');
			assert.deepEqual(codes(await closure({ zone: 'WINDOW' })), ['RSV-900000101', 'RSV-900000102'], 'the hall of both');
			assert.deepEqual(codes(await closure({})), ['RSV-900000101', 'RSV-900000102'], 'whole café, whole day; not the cancelled one');

			const hours = (body: object) => dev.patch(`/api/admin/working-hours/${dow}`, { opensAt: '09:00', closesAt: '21:00', isClosed: false, ...body });
			assert.deepEqual(codes(await hours({ opensAt: '12:00' })), ['RSV-900000101'], 'opening later leaves the morning out');
			assert.deepEqual(codes(await hours({ closesAt: '18:30' })), ['RSV-900000102'], 'closing earlier leaves the evening out');
			assert.deepEqual(codes(await hours({ isClosed: true })), ['RSV-900000101', 'RSV-900000102'], 'a closed day leaves all out');
			assert.deepEqual(codes(await hours({})), [], 'back as it was');
			await prisma.reservation.deleteMany({ where: { id: { in: made.map((r) => r.id) } } });
		});

		test('closures: bad zone / table / time are a 400, not a raw database error', async () => {
			for (const body of [
				{ title: 'x', date: tehranDate(3), zone: 'MARS' },
				{ title: 'x', date: tehranDate(3), tableId: 'nope' },
				{ title: 'x', date: tehranDate(3), startTime: '25:00', endTime: '26:00' },
				{ title: 'x', date: tehranDate(3), startTime: '10:00' },
				{ title: 'x', date: tehranDate(3), startTime: '24:00', endTime: '24:00' },
				{ title: 'x', date: '2026-02-30' },
				{ title: '', date: tehranDate(3) },
			]) {
				const res = await dev.post('/api/admin/closures', body);
				assert.equal(res.status, 400, JSON.stringify(body));
				assert.doesNotMatch(res.text, /prisma/i);
			}
			assert.equal((await dev.post('/api/admin/closures', { title: 'تعمیرات', date: tehranDate(9), zone: 'ROOF' })).status, 201);
		});

		test('impossible dates and times are a 400, not a 500', async () => {
			const q = (params: string) => client().get(`/api/availability?guests=2&durationMinutes=60&${params}`);
			assert.equal((await q('date=2026-02-30&startTime=12:00')).status, 400);
			assert.equal((await q(`date=${tehranDate(3)}&startTime=24:00`)).status, 400);
			assert.equal((await q(`date=${tehranDate(3)}&rangeStart=24:00&rangeEnd=24:00`)).status, 400);
			const hold = async (body: object) =>
				(await customer('09120000004')).post('/api/reservations/hold', {
					tableIds: [tables.b.id],
					durationMinutes: 60,
					guestCount: 2,
					customerName: 'تست',
					customerPhone: '09120000004',
					...body,
				});
			assert.equal((await hold({ date: tehranDate(3), startTime: '25:99' })).status, 400);
			assert.equal((await hold({ date: '2026-13-01', startTime: '12:00' })).status, 400);
		});

		test('OTP with an unknown purpose is a 400', async () => {
			const res = await client().post('/api/otp/send', { phone: '09120000001', purpose: 'HACK' });
			assert.equal(res.status, 400);
			assert.doesNotMatch(res.text, /prisma/i);
		});

		test('customer name is limited', async () => {
			const res = await (await customer('09120000003')).post('/api/reservations/hold', {
				tableIds: [tables.b.id],
				date: tehranDate(6),
				startTime: '12:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'ب'.repeat(200),
				customerPhone: '09120000003',
			});
			assert.equal(res.status, 400);
		});
	});

	// ─── working hours until midnight ────────────────────────────────────────────
	describe('closing at 24:00', () => {
		const day = tehranDate(4);
		const dow = new Date(`${day}T12:00:00+03:30`).getDay();
		const at = (startTime: string, tableId: string) =>
			client()
				.get(`/api/availability?date=${day}&guests=2&durationMinutes=60&startTime=${startTime}`)
				.then((res) => {
					assert.equal(res.status, 200, res.text);
					return res.json.tables.find((t: { id: string }) => t.id === tableId).availability;
				});

		test('working hours accept 24:00 as a closing time only', async () => {
			assert.equal((await dev.patch(`/api/admin/working-hours/${dow}`, { opensAt: '09:00', closesAt: '25:00' })).status, 400);
			assert.equal((await dev.patch(`/api/admin/working-hours/${dow}`, { opensAt: '24:00', closesAt: '24:00' })).status, 400);
			assert.equal((await dev.patch(`/api/admin/working-hours/${dow}`, { opensAt: '09:00', closesAt: '02:00' })).status, 400, 'no past-midnight hours');
			const ok = await dev.patch(`/api/admin/working-hours/${dow}`, { opensAt: '09:00', closesAt: '24:00' });
			assert.equal(ok.status, 200, ok.text);
			assert.equal(ok.json.workingHour.closesAt, '24:00');
		});

		test('a booking may end exactly at midnight, not later', async () => {
			const late = await at('23:00', tables.a.id);
			assert.equal(late.available, true, late.reason);
			assert.equal(late.endTime, '24:00');
			assert.equal((await at('23:30', tables.a.id)).available, false);

			const range = await client().get(`/api/availability?date=${day}&guests=2&durationMinutes=60&rangeStart=22:00&rangeEnd=24:00`);
			assert.equal(range.status, 200, range.text);
			assert.equal(range.json.tables.find((t: { id: string }) => t.id === tables.a.id).availability.startTime, '22:00');

			const booked = await (await customer('09120000020')).post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date: day,
				startTime: '23:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'شب',
				customerPhone: '09120000020',
			});
			assert.equal(booked.status, 201, booked.text);
			assert.equal(new Date(booked.json.reservation.endAt).getTime(), new Date(`${day}T23:00:00+03:30`).getTime() + 3600000);
			assert.equal((await at('23:00', tables.a.id)).available, false, 'the table is taken now');
		});

		test('a closure until 24:00 blocks the last slot', async () => {
			assert.equal((await at('23:00', tables.b.id)).available, true);
			const closure = await dev.post('/api/admin/closures', { title: 'شب خصوصی', date: day, startTime: '23:30', endTime: '24:00', tableId: tables.b.id });
			assert.equal(closure.status, 201, closure.text);
			assert.equal((await at('23:00', tables.b.id)).available, false);
			assert.equal((await dev.del(`/api/admin/closures/${closure.json.closure.id}`)).status, 200);
			assert.equal((await dev.patch(`/api/admin/working-hours/${dow}`, { opensAt: '09:00', closesAt: '21:00' })).status, 200);
		});
	});

	// ─── reservations ────────────────────────────────────────────────────────────
	describe('reservations', () => {
		const date = tehranDate(2);
		const phone = '09121234567';
		let hold: any;
		let guest: Client;

		test('availability shows free tables and connected combos', async () => {
			const res = await client().get(`/api/availability?date=${date}&guests=2&durationMinutes=60&startTime=15:00`);
			assert.equal(res.status, 200, res.text);
			const a = res.json.tables.find((t: { id: string }) => t.id === tables.a.id);
			assert.equal(a.availability.available, true);
			assert.equal(a.availability.matchType, 'perfect');
			const big = await client().get(`/api/availability?date=${date}&guests=7&durationMinutes=60&startTime=15:00`);
			assert.equal(big.json.combos.length, 1);
		});

		test('a guest hold locks the table and only its owner can see or pay it', async () => {
			// a hold needs a verified number: the customer signs in with an SMS code first
			assert.equal(
				(await client().post('/api/reservations/hold', { tableIds: [tables.a.id], date, startTime: '15:00', durationMinutes: 60, guestCount: 2, customerName: 'علی', customerPhone: phone })).status,
				401,
				'no hold without a verified phone',
			);
			guest = await customer(phone, 'علی');
			const res = await guest.post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date,
				startTime: '15:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'علی',
				customerPhone: '+989121234567',
				decoration: true,
			});
			assert.equal(res.status, 201, res.text);
			hold = res.json.reservation;
			assert.equal(hold.status, 'HOLD');
			assert.equal(hold.customerPhone, phone);
			assert.equal(hold.totalAmount, 2 * 100000 + 50000);

			const again = await (await customer('09120000000')).post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date,
				startTime: '15:30',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'رضا',
				customerPhone: '09120000000',
			});
			assert.equal(again.status, 400, 'overlapping hold must be refused');

			assert.equal((await client().get(`/api/reservations/${hold.id}`)).status, 403);
			assert.equal((await guest.get(`/api/reservations/${hold.id}`)).status, 200);
			assert.equal((await client().post(`/api/payments/${hold.id}/request`)).status, 403);
			const pay = await guest.post(`/api/payments/${hold.id}/request`);
			assert.equal(pay.status, 200, pay.text);
			assert.match(pay.json.paymentUrl, /^https:\/\/sandbox\.zarinpal\.com\/pg\/StartPay\//);
		});

		test('admin status changes follow the allowed transitions', async () => {
			const staff = await login('staff', 'StaffPass123');
			const set = (c: Client, status: string) => c.patch(`/api/admin/reservations/${hold.id}/status`, { status });
			assert.equal((await set(dev, 'CONFIRMED')).status, 409, 'a HOLD cannot be confirmed without payment');
			assert.equal((await set(dev, 'COMPLETED')).status, 409);
			assert.equal((await set(staff, 'CONFIRMED')).status, 403);
			assert.equal((await set(dev, 'BOGUS')).status, 400);
			const cancelled = await set(staff, 'CANCELLED');
			assert.equal(cancelled.status, 200);
			assert.equal(cancelled.json.reservation.refundStatus, 'NONE');
			assert.equal((await set(dev, 'CANCELLED')).status, 409, 'cannot cancel twice');
		});

		test('payment-review reservations can be confirmed by a manager', async () => {
			const r = await prisma.reservation.create({
				data: {
					trackingCode: 'RSV-000000001',
					customerName: 'بررسی',
					customerPhone: phone,
					guestCount: 2,
					startAt: new Date(`${date}T16:00:00+03:30`),
					endAt: new Date(`${date}T17:00:00+03:30`),
					durationMinutes: 60,
					status: 'PAYMENT_REVIEW',
					pricePerGuest: 100000,
					totalAmount: 200000,
					tables: { create: [{ tableId: tables.b.id }] },
					payments: { create: { amount: 200000, status: 'REVIEW', method: 'ZARINPAL', provider: 'zarinpal' } },
				},
			});
			const res = await dev.patch(`/api/admin/reservations/${r.id}/status`, { status: 'CONFIRMED' });
			assert.equal(res.status, 200, res.text);
			assert.equal(res.json.reservation.paidAmount, 200000);
			const payment = await prisma.payment.findFirst({ where: { reservationId: r.id } });
			assert.equal(payment?.status, 'PAID');
		});

		test('guest tracks a reservation with an SMS code and cancels it', async () => {
			const manual = await dev.post('/api/admin/reservations/manual', {
				tableIds: [tables.c.id],
				date,
				startTime: '18:00',
				durationMinutes: 90,
				guestCount: 3,
				customerName: 'مریم',
				customerPhone: phone,
			});
			assert.equal(manual.status, 201, manual.text);
			const reservation = manual.json.reservation;
			assert.equal(reservation.status, 'CONFIRMED');

			const visitor = client();
			assert.equal((await visitor.post('/api/otp/send', { phone, purpose: 'GUEST_ACCESS' })).status, 200);
			const code = lastOtp(phone);
			assert.ok(code, 'OTP was "sent" to the console');
			assert.equal(
				(await visitor.post('/api/otp/verify', { phone, code: '000000', purpose: 'GUEST_ACCESS', trackingCode: reservation.trackingCode }))
					.status,
				400,
			);
			const verified = await visitor.post('/api/otp/verify', {
				phone,
				code,
				purpose: 'GUEST_ACCESS',
				trackingCode: reservation.trackingCode,
			});
			assert.equal(verified.status, 200, verified.text);

			const cancelled = await visitor.post(`/api/reservations/${reservation.id}/cancel`, {});
			assert.equal(cancelled.status, 200, cancelled.text);
			assert.equal(cancelled.json.reservation.status, 'CANCELLED');
			// the manual booking counted as paid at the café → refund is owed
			assert.equal(cancelled.json.reservation.refundStatus, 'PENDING');
			const twice = await visitor.post(`/api/reservations/${reservation.id}/cancel`, {});
			assert.equal(twice.status, 409, 'a clear 409, not a 500');
		});

		test('phone and code typed with Persian digits work (Persian keyboards)', async () => {
			const toFa = (s: string) => s.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]);
			const latinPhone = '09127778899';
			const visitor = client();
			const sent = await visitor.post('/api/otp/send', { phone: toFa(latinPhone), purpose: 'LOGIN' });
			assert.equal(sent.status, 200, sent.text);
			const code = lastOtp(latinPhone);
			assert.ok(code, 'OTP went to the normalized number');
			const verified = await visitor.post('/api/otp/verify', { phone: toFa(latinPhone), code: ` ${toFa(code)} `, purpose: 'LOGIN', name: 'سارا' });
			assert.equal(verified.status, 200, verified.text);
			const manual = await dev.post('/api/admin/reservations/manual', {
				tableIds: [tables.a.id],
				date,
				startTime: '12:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'تلفنی',
				customerPhone: '۰۹۱۲۷۷۷۸۸۹۹',
			});
			assert.equal(manual.status, 201, manual.text);
			assert.equal(manual.json.reservation.customerPhone, latinPhone);
		});

		test('staff can book a walk-in for the next hour, online customers cannot', async () => {
			const today = tehranDate(0);
			const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', hour: '2-digit', hour12: false }).format(new Date()));
			// only while the next hour is a working hour (the test café is open 09:00–21:00)
			if (hour + 1 < 9 || hour + 1 >= 20) return;
			const startTime = `${String(hour + 1).padStart(2, '0')}:00`;
			const body = {
				tableIds: [tables.b.id],
				date: today,
				startTime,
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'حضوری',
				customerPhone: '09120000002',
			};
			assert.equal((await (await customer('09120000002')).post('/api/reservations/hold', body)).status, 400, 'online booking keeps the lead time');
			assert.equal((await dev.post('/api/admin/reservations/manual', body)).status, 201);
			const past = { ...body, tableIds: [tables.c.id], startTime: '09:00' };
			if (hour >= 10) assert.equal((await dev.post('/api/admin/reservations/manual', past)).status, 400, 'never in the past');
		});

		test('paying on time confirms the hold', async () => {
			const c = await customer('09120000010');
			const res = await c.post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date: tehranDate(7),
				startTime: '13:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'به‌موقع',
				customerPhone: '09120000010',
			});
			assert.equal(res.status, 201, res.text);
			const pay = await c.post(`/api/payments/${res.json.reservation.id}/request`);
			const authority = pay.json.paymentUrl.split('/').pop();
			const back = await c.get(`/api/payments/callback?Authority=${authority}&Status=OK`);
			assert.equal(back.status, 302);
			assert.match(back.headers.get('location') ?? '', /result=success/);
			const after = await prisma.reservation.findUnique({ where: { id: res.json.reservation.id }, include: { payments: true } });
			assert.ok(after);
			assert.equal(after.status, 'CONFIRMED');
			assert.equal(after.payments[0].status, 'PAID');
			assert.equal(after.payments[0].refId, '987654');
		});

		test('a payment that arrives after the hold expired never double-books the table', async () => {
			const date = tehranDate(8);
			const first = await customer('09120000011');
			const h1 = await first.post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date,
				startTime: '14:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'دیرکرد',
				customerPhone: '09120000011',
			});
			assert.equal(h1.status, 201, h1.text);
			const pay = await first.post(`/api/payments/${h1.json.reservation.id}/request`);
			const authority = pay.json.paymentUrl.split('/').pop();
			// the customer stays on the gateway too long: the hold expires and someone else books the table
			await prisma.reservation.update({ where: { id: h1.json.reservation.id }, data: { status: 'EXPIRED' } });
			const h2 = await (await customer('09120000012')).post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date,
				startTime: '14:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'نفر دوم',
				customerPhone: '09120000012',
			});
			assert.equal(h2.status, 201, h2.text);

			const back = await first.get(`/api/payments/callback?Authority=${authority}&Status=OK`);
			assert.match(back.headers.get('location') ?? '', /result=review/);
			const late = await prisma.reservation.findUnique({ where: { id: h1.json.reservation.id }, include: { payments: true } });
			assert.ok(late);
			assert.equal(late.status, 'PAYMENT_REVIEW');
			assert.equal(late.payments[0].status, 'REVIEW');
			// the gateway's answer repeated (refresh, history): the table is still taken, so it is never confirmed
			const again = await first.get(`/api/payments/callback?Authority=${authority}&Status=OK`);
			assert.match(again.headers.get('location') ?? '', /result=review/);
			assert.equal((await prisma.reservation.findUnique({ where: { id: late.id } }))?.status, 'PAYMENT_REVIEW');

			// the manager cannot confirm it (table taken) but can cancel it, which records the refund
			assert.equal((await dev.patch(`/api/admin/reservations/${late.id}/status`, { status: 'CONFIRMED' })).status, 409);
			const cancelled = await dev.patch(`/api/admin/reservations/${late.id}/status`, { status: 'CANCELLED' });
			assert.equal(cancelled.status, 200);
			assert.equal(cancelled.json.reservation.refundStatus, 'PENDING');
		});

		test('a late payment is still confirmed when the table is free', async () => {
			const c = await customer('09120000013');
			const res = await c.post('/api/reservations/hold', {
				tableIds: [tables.c.id],
				date: tehranDate(8),
				startTime: '19:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: 'دیر ولی آزاد',
				customerPhone: '09120000013',
			});
			const pay = await c.post(`/api/payments/${res.json.reservation.id}/request`);
			const authority = pay.json.paymentUrl.split('/').pop();
			await prisma.reservation.update({ where: { id: res.json.reservation.id }, data: { status: 'EXPIRED' } });
			const back = await c.get(`/api/payments/callback?Authority=${authority}&Status=OK`);
			assert.match(back.headers.get('location') ?? '', /result=success/);
			assert.equal((await prisma.reservation.findUnique({ where: { id: res.json.reservation.id } }))?.status, 'CONFIRMED');
		});

		test('paying on an older gateway page is found; a second payment is owed back; the invoice comes with the payment', async () => {
			const c = await customer('09120000020');
			const res = await c.post('/api/reservations/hold', {
				tableIds: [tables.a.id],
				date: tehranDate(10),
				startTime: '13:00',
				durationMinutes: 60,
				guestCount: 2,
				customerName: '  دو صفحه  ',
				customerPhone: '09129999999', // someone else's number: ignored
			});
			assert.equal(res.status, 201, res.text);
			const id = res.json.reservation.id;
			assert.equal(res.json.reservation.customerName, 'دو صفحه', 'the name is saved trimmed');
			assert.equal(res.json.reservation.customerPhone, '09120000020', 'booked with the verified number, not the one in the request');
			assert.equal(res.json.reservation.invoice, null, 'no invoice for an unpaid hold');
			// the customer's view of it carries no gateway internals
			const seen = await c.get(`/api/reservations/${id}`);
			assert.equal(seen.status, 200);
			for (const key of ['rawResponse', 'authority', 'isMock']) assert.ok(!(key in seen.json.reservation.payments[0]), key);

			// two trips to the gateway: each gets its own payment
			const first = (await c.post(`/api/payments/${id}/request`)).json.paymentUrl.split('/').pop();
			const second = (await c.post(`/api/payments/${id}/request`)).json.paymentUrl.split('/').pop();
			assert.notEqual(first, second);
			assert.equal(await prisma.payment.count({ where: { reservationId: id } }), 2);

			// paid on the FIRST page: before, the second trip had overwritten its authority and this was lost
			const back = await c.get(`/api/payments/callback?Authority=${first}&Status=OK`);
			assert.match(back.headers.get('location') ?? '', /result=success/);
			const paid = await prisma.reservation.findUnique({ where: { id }, include: { payments: true, invoice: true } });
			assert.equal(paid?.status, 'CONFIRMED');
			assert.ok(paid?.invoice?.number, 'the invoice is issued with the payment');
			assert.deepEqual(paid?.payments.map((p) => p.status).sort(), ['FAILED', 'PAID']);

			// then also paid on the second page: confirmed stays confirmed, the second payment is owed back
			const dup = await c.get(`/api/payments/callback?Authority=${second}&Status=OK`);
			assert.match(dup.headers.get('location') ?? '', /result=duplicate/);
			const after = await prisma.reservation.findUnique({ where: { id }, include: { payments: true } });
			assert.equal(after?.status, 'CONFIRMED');
			assert.equal(after?.refundStatus, 'PENDING');
			assert.deepEqual(after?.payments.map((p) => p.status).sort(), ['PAID', 'REFUND_PENDING']);
			// and repeating the first answer changes nothing
			const repeat = await c.get(`/api/payments/callback?Authority=${first}&Status=OK`);
			assert.match(repeat.headers.get('location') ?? '', /result=success/);
		});

		test('a repeated «NOK» answer never fails a payment that is under review', async () => {
			const r = await prisma.reservation.create({
				data: {
					trackingCode: 'RSV-000000003',
					customerName: 'بررسی',
					customerPhone: '09120000021',
					guestCount: 2,
					startAt: new Date(`${tehranDate(11)}T12:00:00+03:30`),
					endAt: new Date(`${tehranDate(11)}T13:00:00+03:30`),
					durationMinutes: 60,
					status: 'PAYMENT_REVIEW',
					pricePerGuest: 100000,
					totalAmount: 200000,
					tables: { create: [{ tableId: tables.b.id }] },
					payments: { create: { amount: 200000, status: 'REVIEW', method: 'ZARINPAL', provider: 'zarinpal', authority: 'AREVIEW1' } },
				},
			});
			const back = await client().get('/api/payments/callback?Authority=AREVIEW1&Status=NOK');
			assert.equal(back.status, 302);
			assert.equal((await prisma.payment.findFirst({ where: { reservationId: r.id } }))?.status, 'REVIEW');
			assert.equal((await prisma.reservation.findUnique({ where: { id: r.id } }))?.status, 'PAYMENT_REVIEW');
		});

		test('only a manager records that a refund was paid back', async () => {
			assert.equal(
				(await dev.post('/api/admin/admins', { username: 'refund-main', name: 'مدیر', role: 'MAIN', password: 'RefundPass123' })).status,
				201,
			);
			const main = await login('refund-main', 'RefundPass123');
			const staff = await login('staff', 'StaffPass123');
			const r = await prisma.reservation.create({
				data: {
					trackingCode: 'RSV-000000004',
					customerName: 'بازگشت',
					customerPhone: '09120000022',
					guestCount: 2,
					startAt: new Date(`${tehranDate(12)}T12:00:00+03:30`),
					endAt: new Date(`${tehranDate(12)}T13:00:00+03:30`),
					durationMinutes: 60,
					status: 'CONFIRMED',
					pricePerGuest: 100000,
					totalAmount: 200000,
					paidAmount: 200000,
					tables: { create: [{ tableId: tables.b.id }] },
					payments: { create: { amount: 200000, status: 'PAID', method: 'ZARINPAL', provider: 'zarinpal' } },
				},
			});
			assert.equal((await dev.patch(`/api/admin/reservations/${r.id}/status`, { status: 'CANCELLED' })).json.reservation.refundStatus, 'PENDING');
			assert.equal((await staff.post(`/api/admin/reservations/${r.id}/refund-done`, {})).status, 403);
			const done = await main.post(`/api/admin/reservations/${r.id}/refund-done`, {});
			assert.equal(done.status, 200, done.text);
			assert.equal(done.json.reservation.refundStatus, 'DONE');
			assert.equal((await prisma.payment.findFirst({ where: { reservationId: r.id } }))?.status, 'REFUNDED');
			assert.equal((await main.post(`/api/admin/reservations/${r.id}/refund-done`, {})).status, 409, 'recorded once');
			const action = await dev.get('/api/admin/reservations?filter=action');
			assert.ok(!action.json.reservations.some((x: { id: string }) => x.id === r.id), 'no longer waiting for action');
		});

		test('SMS codes: one per minute per number, and five guesses per code', async () => {
			const phone = '09129990000';
			const visitor = client();
			assert.equal((await visitor.post('/api/otp/send', { phone, purpose: 'LOGIN' })).status, 200);
			assert.equal((await visitor.post('/api/otp/send', { phone, purpose: 'LOGIN' })).status, 429, 'a second code within a minute');
			const code = lastOtp(phone);
			assert.ok(code);
			const wrong = code === '000000' ? '111111' : '000000';
			for (let i = 0; i < 5; i++) {
				assert.equal((await visitor.post('/api/otp/verify', { phone, code: wrong, purpose: 'LOGIN', name: 'حدس' })).status, 400);
			}
			assert.equal((await visitor.post('/api/otp/verify', { phone, code, purpose: 'LOGIN', name: 'حدس' })).status, 400, 'the code is spent after five wrong guesses');
		});

		test('the account comes back without its internals', async () => {
			const phone = '09129990001';
			const visitor = client();
			assert.equal((await visitor.post('/api/otp/send', { phone, purpose: 'LOGIN' })).status, 200);
			const verified = await visitor.post('/api/otp/verify', { phone, code: lastOtp(phone), purpose: 'LOGIN', name: 'حساب' });
			assert.equal(verified.status, 200, verified.text);
			assert.deepEqual(Object.keys(verified.json.user).sort(), ['id', 'name', 'phone']);
			assert.deepEqual(Object.keys((await visitor.get('/api/me')).json.user).sort(), ['id', 'name', 'phone']);
		});

		test('closed days are marked in the booking config', async () => {
			const day = tehranDate(13);
			const closure = await dev.post('/api/admin/closures', { title: 'تعمیرات', date: day });
			assert.equal(closure.status, 201, closure.text);
			const cfg = await client().get('/api/config');
			assert.ok(cfg.json.closedDates.includes(day));
		});

		test('the old "change reservation" API is gone', async () => {
			const res = await dev.post(`/api/reservations/${hold.id}/change/hold`, { tableIds: [tables.b.id] });
			assert.equal(res.status, 404);
		});

		test('cancelling a manually paid reservation records the refund', async () => {
			const r = await prisma.reservation.create({
				data: {
					trackingCode: 'RSV-000000002',
					customerName: 'تغییر',
					customerPhone: '09120000014',
					guestCount: 2,
					startAt: new Date(`${tehranDate(9)}T12:00:00+03:30`),
					endAt: new Date(`${tehranDate(9)}T13:00:00+03:30`),
					durationMinutes: 60,
					status: 'CONFIRMED',
					pricePerGuest: 100000,
					totalAmount: 200000,
					paidAmount: 200000,
					tables: { create: [{ tableId: tables.b.id }] },
					payments: { create: { amount: 200000, status: 'PAID', method: 'MANUAL', provider: 'manual' } },
				},
			});
			const res = await dev.patch(`/api/admin/reservations/${r.id}/status`, { status: 'CANCELLED' });
			assert.equal(res.json.reservation.refundStatus, 'PENDING');
		});

		test('dashboard combines reservation and menu numbers', async () => {
			const res = await dev.get('/api/admin/dashboard');
			assert.equal(res.status, 200);
			for (const key of ['actionNeeded', 'totalRevenue', 'visitorsToday', 'productsCount', 'categoriesCount', 'reviewsPending']) {
				assert.equal(typeof res.json[key], 'number', key);
			}
			assert.ok(res.json.actionNeeded >= 1, 'the pending refund needs attention');
			// the redesigned dashboard: today, this week against the last, and two weeks of charts
			for (const key of ['reservations', 'guests', 'revenue', 'visitors']) assert.equal(typeof res.json.today[key], 'number', `today.${key}`);
			for (const key of ['revenue', 'revenuePrev', 'reservations', 'reservationsPrev', 'visitors', 'visitorsPrev']) {
				assert.equal(typeof res.json.week[key], 'number', `week.${key}`);
			}
			assert.equal(res.json.series.length, 14);
			assert.match(res.json.series[13].date, /^\d{4}-\d{2}-\d{2}$/);
			assert.equal(res.json.today.visitors, res.json.visitorsToday);
			const sum = (from: number, to: number, key: string) =>
				res.json.series.slice(from, to).reduce((total: number, day: Record<string, number>) => total + day[key], 0);
			assert.equal(res.json.week.revenue, sum(7, 14, 'revenue'), 'the week is the last seven days of the series');
			assert.equal(res.json.week.reservationsPrev, sum(0, 7, 'reservations'));
		});
	});

	describe('reservation fixes', () => {
		const date = tehranDate(5);
		const hold = (c: Client, body: Record<string, unknown>) =>
			c.post('/api/reservations/hold', { date, durationMinutes: 60, guestCount: 2, customerName: 'مشتری', ...body });

		test('signing in without a name keeps the account name (it is not replaced by a booking name)', async () => {
			const phone = '09125550001';
			const owner = await customer(phone, 'آروین');
			// booked for someone else
			assert.equal((await hold(owner, { tableIds: [tables.a.id], startTime: '10:00', customerName: 'مریم' })).status, 201);
			// a new code is one a minute: the first one is made a few minutes old
			await prisma.otpCode.updateMany({ where: { phone }, data: { createdAt: new Date(Date.now() - 5 * 60 * 1000) } });
			const again = client();
			assert.equal((await again.post('/api/otp/send', { phone, purpose: 'LOGIN' })).status, 200);
			const verified = await again.post('/api/otp/verify', { phone, code: lastOtp(phone), purpose: 'LOGIN' });
			assert.equal(verified.status, 200, verified.text);
			assert.equal(verified.json.user.name, 'آروین');
			// a new number without a name still takes the name of its phone booking
			const fresh = '09125550002';
			assert.equal((await dev.post('/api/admin/reservations/manual', { tableIds: [tables.b.id], date, startTime: '10:00', durationMinutes: 60, guestCount: 2, customerName: 'رزرو تلفنی', customerPhone: fresh })).status, 201);
			const visitor = client();
			assert.equal((await visitor.post('/api/otp/send', { phone: fresh, purpose: 'LOGIN' })).status, 200);
			const created = await visitor.post('/api/otp/verify', { phone: fresh, code: lastOtp(fresh), purpose: 'LOGIN' });
			assert.equal(created.status, 200, created.text);
			assert.equal(created.json.user.name, 'رزرو تلفنی');
		});

		test('going back and picking the same table again works: the earlier unpaid hold lets go', async () => {
			const c = await customer('09125550003');
			const first = await hold(c, { tableIds: [tables.c.id], startTime: '12:00' });
			assert.equal(first.status, 201, first.text);
			// the map shows the table free again to its holder (so it can be picked again), busy to everyone else
			const look = async (who: Client) =>
				(await who.get(`/api/availability?date=${date}&guests=2&durationMinutes=60&startTime=12:00`)).json.tables.find((t: { id: string }) => t.id === tables.c.id).availability.available;
			assert.equal(await look(c), true);
			assert.equal(await look(client()), false);
			const second = await hold(c, { tableIds: [tables.c.id], startTime: '12:00' });
			assert.equal(second.status, 201, second.text);
			assert.equal((await prisma.reservation.findUnique({ where: { id: first.json.reservation.id } }))?.status, 'EXPIRED');
			assert.equal((await prisma.payment.findFirst({ where: { reservationId: first.json.reservation.id } }))?.status, 'FAILED');
			// someone else's hold is not touched, and still blocks the table
			const other = await hold(await customer('09125550004'), { tableIds: [tables.c.id], startTime: '12:00' });
			assert.equal(other.status, 400);
			assert.equal((await prisma.reservation.findUnique({ where: { id: second.json.reservation.id } }))?.status, 'HOLD');
		});

		test('two «پرداخت» taps at once: both gateway pages are found', async () => {
			const c = await customer('09125550005');
			const res = await hold(c, { tableIds: [tables.a.id], startTime: '13:00' });
			assert.equal(res.status, 201, res.text);
			const id = res.json.reservation.id;
			const [one, two] = await Promise.all([c.post(`/api/payments/${id}/request`), c.post(`/api/payments/${id}/request`)]);
			const authorities = [one, two].map((r) => r.json.paymentUrl.split('/').pop());
			assert.notEqual(authorities[0], authorities[1]);
			assert.equal(await prisma.payment.count({ where: { reservationId: id, authority: { in: authorities } } }), 2, 'each page has its own payment');
			const back = await c.get(`/api/payments/callback?Authority=${authorities[0]}&Status=OK`);
			assert.match(back.headers.get('location') ?? '', /result=success/);
		});

		test('tables booked together: any connected set, checked as asked; unconnected tables are refused', async () => {
			const c = await customer('09125550006');
			const together = await hold(c, { tableIds: [tables.b.id, tables.c.id], startTime: '16:00', guestCount: 7 });
			assert.equal(together.status, 201, together.text);
			const apart = await dev.post('/api/admin/reservations/manual', { tableIds: [tables.a.id, tables.b.id], date, startTime: '18:00', durationMinutes: 60, guestCount: 5, customerName: 'دو میز', customerPhone: '09125550007' });
			assert.equal(apart.status, 400);
			assert.match(apart.json.message, /وصل نیستند/);
			const tooMany = await dev.post('/api/admin/reservations/manual', { tableIds: [tables.b.id, tables.c.id], date, startTime: '18:00', durationMinutes: 60, guestCount: 9, customerName: 'زیاد', customerPhone: '09125550007' });
			assert.equal(tooMany.status, 400);
			assert.match(tooMany.json.message, /ظرفیت/);
			const staff = await dev.post('/api/admin/reservations/manual', { tableIds: [tables.c.id, tables.b.id], date, startTime: '18:00', durationMinutes: 60, guestCount: 6, customerName: 'گروه', customerPhone: '09125550007' });
			assert.equal(staff.status, 201, staff.text);
		});

		test('bookings stop at the last day the booking page offers; messages use Persian numbers', async () => {
			const cfg = (await client().get('/api/config')).json;
			const lastDay = cfg.dates[cfg.dates.length - 1];
			assert.equal(lastDay, tehranDate(cfg.settings.reservationWindowDays - 1));
			const beyond = await client().get(`/api/availability?date=${tehranDate(cfg.settings.reservationWindowDays)}&guests=2&durationMinutes=60&startTime=15:00`);
			assert.equal(beyond.status, 200);
			assert.match(beyond.json.tables[0].availability.reason, /روز پیش رو/);
			const soon = await client().get(`/api/availability?date=${tehranDate(0)}&guests=2&durationMinutes=600&startTime=12:00`);
			assert.match(soon.json.tables[0].availability.reason, /مدت رزرو باید بین ۱ ساعت تا ۴ ساعت باشد/);
		});

		test('the café\'s notes add up, are not shown to the customer, and a repeated answer is noted once', async () => {
			const c = await customer('09125550008');
			const res = await hold(c, { tableIds: [tables.a.id], startTime: '19:00' });
			const id = res.json.reservation.id;
			const authority = (await c.post(`/api/payments/${id}/request`)).json.paymentUrl.split('/').pop();
			await prisma.reservation.update({ where: { id }, data: { status: 'EXPIRED' } });
			await hold(await customer('09125550009'), { tableIds: [tables.a.id], startTime: '19:00' });
			await c.get(`/api/payments/callback?Authority=${authority}&Status=OK`);
			await c.get(`/api/payments/callback?Authority=${authority}&Status=OK`);
			const review = await prisma.reservation.findUnique({ where: { id } });
			assert.equal(review?.status, 'PAYMENT_REVIEW');
			assert.equal(review?.notes?.split('\n').length, 1, 'noted once');
			assert.ok(!('notes' in (await c.get(`/api/reservations/${id}`)).json.reservation), 'the customer does not get the notes');
			await dev.patch(`/api/admin/reservations/${id}/status`, { status: 'CANCELLED', notes: 'تماس گرفته شد' });
			const notes = (await prisma.reservation.findUnique({ where: { id } }))?.notes ?? '';
			assert.equal(notes.split('\n').length, 2, notes);
			assert.ok((await dev.get('/api/admin/reservations?filter=action')).json.reservations.some((r: { id: string; notes: string }) => r.id === id && r.notes.includes('تماس')));
		});

		test('«تکمیل‌شده» and «عدم حضور» can be corrected into each other, nothing else', async () => {
			const yesterday = tehranDate(-1);
			const r = await prisma.reservation.create({
				data: {
					trackingCode: 'RSV-000000005',
					customerName: 'حضور',
					customerPhone: '09125550010',
					guestCount: 2,
					startAt: new Date(`${yesterday}T12:00:00+03:30`),
					endAt: new Date(`${yesterday}T13:00:00+03:30`),
					durationMinutes: 60,
					status: 'CONFIRMED',
					pricePerGuest: 100000,
					totalAmount: 200000,
					paidAmount: 200000,
					tables: { create: [{ tableId: tables.a.id }] },
				},
			});
			const staff = await login('staff', 'StaffPass123');
			const set = (status: string) => staff.patch(`/api/admin/reservations/${r.id}/status`, { status });
			assert.equal((await set('NO_SHOW')).status, 200);
			assert.equal((await set('COMPLETED')).status, 200, 'a wrong «عدم حضور» is corrected');
			assert.equal((await set('NO_SHOW')).status, 200);
			assert.equal((await set('CANCELLED')).status, 409);
		});

		test('reports: «پیش‌رو» is what is still to come; the busiest tables count real bookings only', async () => {
			const report = (await dev.get('/api/admin/reports/revenue')).json;
			assert.equal(report.upcoming, await prisma.reservation.count({ where: { status: 'CONFIRMED', startAt: { gte: new Date() } } }));
			const held = await prisma.reservationTable.count({ where: { reservation: { status: { in: ['CONFIRMED', 'COMPLETED', 'NO_SHOW'] } } } });
			assert.ok(report.topTables.reduce((sum: number, t: { count: number }) => sum + t.count, 0) <= held);
		});
	});

	// ─── the café's name and a new floor plan ────────────────────────────────────
	describe('brand and floor plan', () => {
		const booking = (trackingCode: string, tableId: string, day: string, status: ReservationStatus) =>
			prisma.reservation.create({
				data: {
					trackingCode,
					customerName: 'نقشه',
					customerPhone: '09125550041',
					guestCount: 2,
					startAt: new Date(`${day}T12:00:00+03:30`),
					endAt: new Date(`${day}T13:00:00+03:30`),
					durationMinutes: 60,
					status,
					pricePerGuest: 100000,
					totalAmount: 200000,
					paidAmount: 200000,
					tables: { create: [{ tableId }] },
				},
			});
		const extraTable = (code: string, x: number) =>
			prisma.cafeTable.create({
				data: { code, displayNumber: code, zone: 'WINDOW', shape: 'SQUARE', x, y: 700, capacity: 2, maxGuests: 2, minGuests: 1 },
			});
		const seats = (n: number) => Array.from({ length: n }, (_, i) => ({ x: 0, y: i % 2 ? 50 : -50, angle: i % 2 ? 180 : 0 }));

		test('pages and SMS carry the name of src/brand.ts; the old name is gone', async () => {
			const about = await client().get('/');
			assert.equal(about.status, 200);
			assert.ok(about.text.includes(`<title>${BRAND.cafeFa} تبریز | منو، ساعت کاری و رزرو میز</title>`), about.text.slice(0, 400));
			assert.doesNotMatch(about.text, /%BRAND_|روف|Roof/);
			assert.ok(about.text.includes(`href="${BRAND.logo.mark}"`), 'tab icon');
			assert.ok((await client().get('/admin/login')).text.includes(`ورود ادمین · ${BRAND.nameEn}`));
			const otp = smsLog.filter((line) => line.includes('[OTP]'));
			assert.ok(otp.length && otp.every((line) => line.includes(`کد تایید ${BRAND.nameFa}:`)), otp[0]);
			assert.ok(!smsLog.some((line) => line.includes('Roof')), 'no SMS says Roof');
			// the name is not a database setting any more (one that changed nothing)
			assert.equal((await dev.patch('/api/admin/settings', { cafeName: 'X' })).status, 400);
		});

		test('a new floor plan: tables move, used ones retire, unused ones go; bookings to come stop it', async () => {
			const { applyLayout, parseLayout } = await import('../src/services/floor-plan.service.js');
			const used = await extraTable('X1', 600);
			const unused = await extraTable('X2', 700);
			const booked = await extraTable('X3', 800);
			const past = await booking('RSV-900000201', used.id, tehranDate(-3), 'COMPLETED');
			const coming = await booking('RSV-900000202', booked.id, tehranDate(5), 'CONFIRMED');

			const keep = (await prisma.cafeTable.findMany({ where: { retiredAt: null } })).filter((t) => !t.code.startsWith('X'));
			const codeOf = new Map(keep.map((t) => [t.id, t.code]));
			const pairs = (await prisma.tableConnection.findMany())
				.filter((c) => codeOf.has(c.tableAId) && codeOf.has(c.tableBId))
				.map((c) => [codeOf.get(c.tableAId), codeOf.get(c.tableBId)]);
			const layout = parseLayout({
				tables: [
					...keep.map((t) => ({ ...t, x: t.id === tables.a.id ? t.x + 10 : t.x, chairs: seats(t.capacity) })),
					{ code: 'N1', displayNumber: 'N1', zone: 'CENTER', shape: 'ROUND', capacity: 4, minGuests: 2, maxGuests: 4, x: 900, y: 450, width: 76, height: 76, rotation: 0, chairs: seats(4) },
				],
				connections: pairs,
			});

			await assert.rejects(applyLayout(layout, { client: prisma }), /RSV-900000202/, 'a booking to come is on X3');
			assert.equal(await prisma.cafeTable.count({ where: { code: 'N1' } }), 0, 'nothing changed');

			await prisma.reservation.update({ where: { id: coming.id }, data: { status: 'CANCELLED' } });
			const done = await applyLayout(layout, { client: prisma });
			assert.deepEqual(done, { created: 1, updated: keep.length, deleted: 1, retired: 2, connections: pairs.length });
			assert.equal(await prisma.cafeTable.count({ where: { id: unused.id } }), 0, 'never used: deleted');
			for (const id of [used.id, booked.id]) {
				const t = await prisma.cafeTable.findUnique({ where: { id } });
				assert.ok(t?.retiredAt && !t.isActive, 'used: retired');
			}
			assert.equal((await prisma.cafeTable.findUnique({ where: { id: tables.a.id } }))?.x, tables.a.x + 10, 'moved');
			// old bookings keep their table; maps, searches and the panel no longer show it
			const kept = await prisma.reservation.findUnique({ where: { id: past.id }, include: { tables: { include: { table: true } } } });
			assert.equal(kept?.tables[0].table.code, 'X1');
			const shown = (await dev.get('/api/admin/tables')).json.tables.map((t: { code: string }) => t.code);
			assert.ok(shown.includes('N1') && !shown.includes('X1') && !shown.includes('X3'), shown.join(','));
			const searched = (await client().get(`/api/availability?date=${tehranDate(6)}&guests=2&durationMinutes=60&startTime=12:00`)).json.tables;
			assert.ok(!searched.some((t: { code: string }) => t.code === 'X1' || t.code === 'X3'));
			assert.equal((await dev.patch(`/api/admin/tables/${used.id}`, { isActive: true })).status, 404, 'a retired table cannot be edited');

			assert.deepEqual(await applyLayout(layout, { client: prisma }), { created: 0, updated: keep.length + 1, deleted: 0, retired: 0, connections: pairs.length }, 'safe to run again');
		});

		test('«حذف میز» in the editor: unused → deleted, used → off the map, booked → refused', async () => {
			const fresh = await extraTable('Y1', 600);
			const del = await dev.del(`/api/admin/tables/${fresh.id}`);
			assert.equal(del.status, 200, del.text);
			assert.equal(del.json.outcome, 'deleted');

			const old = await extraTable('Y2', 700);
			await booking('RSV-900000203', old.id, tehranDate(-2), 'COMPLETED');
			const retire = await dev.del(`/api/admin/tables/${old.id}`);
			assert.equal(retire.status, 200, 'before: a 409, the table could never leave the map');
			assert.equal(retire.json.outcome, 'retired');
			assert.equal((await dev.del(`/api/admin/tables/${old.id}`)).status, 404);
			assert.equal((await dev.post('/api/admin/table-connections', { tableAId: old.id, tableBId: tables.b.id })).status, 404);
			assert.equal((await dev.post('/api/admin/closures', { title: 'x', date: tehranDate(4), tableId: old.id })).status, 400);

			const busy = await extraTable('Y3', 800);
			await booking('RSV-900000204', busy.id, tehranDate(4), 'CONFIRMED');
			const refused = await dev.del(`/api/admin/tables/${busy.id}`);
			assert.equal(refused.status, 409);
			assert.match(refused.json.message, /RSV-900000204/);
		});
	});

	describe('«صدا کردن گارسون» (QR code on the table)', () => {
		const svc = () => import('../src/services/waiter-call.service.js');
		let token = '';
		let hours: { dayOfWeek: number; opensAt: string; closesAt: string; isClosed: boolean }[] = [];

		before(async () => {
			const { tablesWithCodes } = await svc();
			const list = await tablesWithCodes();
			token = list.find((t) => t.id === tables.a.id)!.callCode!.token;
			// calls are only taken while the café is open: open all day for these tests, the real hours back after
			hours = await prisma.workingHour.findMany();
			await prisma.workingHour.updateMany({ data: { opensAt: '00:00', closesAt: '24:00', isClosed: false } });
		});

		after(async () => {
			for (const h of hours) await prisma.workingHour.update({ where: { dayOfWeek: h.dayOfWeek }, data: h });
		});

		test('the code is a random token, never in the table rows the site or a reservation shows', async () => {
			assert.match(token, /^[\w-]{12}$/);
			const publicTables = await client().get('/api/tables');
			assert.ok(!publicTables.text.includes(token), 'not on the booking map');
			assert.ok(!(await dev.get('/api/admin/tables')).text.includes(token), 'not in the admin table list either');
			assert.equal((await client().get('/api/table-call/not-a-real-token')).status, 404);
			const view = await client().get(`/api/table-call/${token}`);
			assert.equal(view.status, 200);
			assert.equal(view.json.table.displayNumber, tables.a.displayNumber);
			assert.equal(view.json.table.id, undefined, 'the guest gets the number, not the table id');
		});

		test('a guest calls; the same call twice is one call; a new one waits for the cooldown; the panel answers', async () => {
			const guest = client();
			assert.equal((await guest.post(`/api/table-call/${token}`, { kind: 'COFFEE' })).status, 400);
			const first = await guest.post(`/api/table-call/${token}`, { kind: 'WAITER' });
			assert.equal(first.status, 201, first.text);
			const again = await guest.post(`/api/table-call/${token}`, { kind: 'WAITER' });
			assert.equal(again.json.call.id, first.json.call.id, 'pressed twice: still one call');
			const bill = await guest.post(`/api/table-call/${token}`, { kind: 'BILL' });
			assert.equal(bill.status, 429, 'another kind right after: wait a little');
			assert.match(bill.json.message, /صبر/);

			const list = await dev.get('/api/admin/waiter-calls');
			assert.equal(list.status, 200);
			const mine = list.json.open.find((c: { id: string }) => c.id === first.json.call.id);
			assert.equal(mine.table.displayNumber, tables.a.displayNumber);
			assert.equal(mine.kind, 'WAITER');

			const handled = await dev.patch(`/api/admin/waiter-calls/${mine.id}`, {});
			assert.equal(handled.status, 200);
			assert.ok(handled.json.done.some((c: { id: string; handledBy: { name: string } }) => c.id === mine.id && c.handledBy));
			assert.equal((await dev.patch(`/api/admin/waiter-calls/${mine.id}`, {})).status, 404, 'answered once');
			const seen = await guest.get(`/api/table-call/${token}`);
			assert.equal(seen.json.calls[0].status, 'DONE', 'the guest sees it was answered');
		});

		test('a guest may take a call back; outside the working hours nothing is sent', async () => {
			const { createCall, cancelCall } = await svc();
			await prisma.waiterCall.deleteMany({ where: { tableId: tables.b.id } });
			const made = await createCall(tables.b.id, 'BILL');
			assert.ok(made.ok);
			assert.ok(await cancelCall(tables.b.id, made.ok ? made.call.id : ''));
			assert.equal((await prisma.waiterCall.findFirst({ where: { tableId: tables.b.id } }))?.status, 'CANCELLED');
			await prisma.workingHour.updateMany({ data: { isClosed: true } });
			const closed = await createCall(tables.c.id, 'WAITER');
			assert.equal(closed.ok, false);
			assert.equal(closed.ok ? 0 : closed.status, 409);
			await prisma.workingHour.updateMany({ data: { isClosed: false } });
		});

		test('the panel hears a call at once (live line), and the QR sheet is for admins only', async () => {
			const controller = new AbortController();
			const cookie = [...dev.jar].map(([k, v]) => `${k}=${v}`).join('; ');
			const stream = await fetch(`${base}/api/admin/waiter-calls/stream`, { headers: { cookie }, signal: controller.signal });
			assert.equal(stream.status, 200);
			assert.match(stream.headers.get('content-type') ?? '', /event-stream/);
			const reader = stream.body!.getReader();
			const { notifyCallsChanged } = await svc();
			let text = '';
			const readUntil = async () => {
				while (!text.includes('event: changed')) {
					const { value, done } = await reader.read();
					if (done) break;
					text += new TextDecoder().decode(value);
				}
			};
			setTimeout(() => notifyCallsChanged(), 50);
			await readUntil();
			assert.match(text, /event: changed/);
			controller.abort();

			const anonymous = await client().get('/admin/table-qr');
			assert.equal(anonymous.status, 302);
			assert.equal(anonymous.headers.get('location'), '/admin/login');
			const sheet = await dev.get('/admin/table-qr');
			assert.equal(sheet.status, 200);
			assert.match(sheet.text, /<svg/);
			assert.ok(sheet.text.includes(`میز`));

			const replaced = await dev.post('/api/admin/table-codes/replace', {});
			assert.equal(replaced.status, 200);
			assert.equal((await client().get(`/api/table-call/${token}`)).status, 404, 'the old sticker stops working');
		});
	});

	describe('sign-in and access (security)', () => {
		const cookieOf = (c: Client) => [...c.jar].map(([k, v]) => `${k}=${v}`).join('; ');
		/** A second browser with a copy of this one's cookies. */
		const copyOf = (c: Client) => {
			const copy = client();
			for (const [name, value] of c.jar) copy.jar.set(name, value);
			return copy;
		};
		const until = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
			let text = '';
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return text;
				text += new TextDecoder().decode(value);
			}
		};
		let manager: Client;
		let staff: Client;
		let staffId: string;

		before(async () => {
			for (const [username, role] of [['sec-main', 'MAIN'], ['sec-staff', 'SECONDARY']]) {
				const made = await dev.post('/api/admin/admins', { username, name: username, role, password: 'Night-Tea-42' });
				assert.equal(made.status, 201, made.text);
				if (role === 'SECONDARY') staffId = made.json.admin.id;
			}
			manager = await login('sec-main', 'Night-Tea-42');
			staff = await login('sec-staff', 'Night-Tea-42');
		});

		test('every route of the panel: nothing without signing in, and only the listed ones for each role', async () => {
			const { adminRouter } = await import('../src/routes/admin.routes.js');
			interface Layer {
				route?: { path: string; methods: Record<string, boolean> };
				handle: { stack?: Layer[] };
			}
			const walk = (stack: Layer[]): string[] =>
				stack.flatMap((l) => (l.route ? Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route!.path}`) : l.handle.stack ? walk(l.handle.stack) : []));
			const routes = walk((adminRouter as unknown as { stack: Layer[] }).stack);
			assert.ok(routes.length > 60, `${routes.length} routes`);

			// what a waiter may do. A new route that is not here must refuse staff: decide, then add it on purpose.
			const STAFF = new Set([
				'GET /me', 'POST /me/password', 'GET /waiter-calls', 'PATCH /waiter-calls/:id', 'GET /waiter-calls/stream',
				'GET /reservations/counts', 'GET /reservations', 'POST /reservations/manual', 'PATCH /reservations/:id/status', 'GET /tables', 'GET /settings',
				'POST /upload', 'GET /menu-types', 'GET /categories', 'POST /categories', 'PATCH /categories/:id', 'DELETE /categories/:id',
				'GET /addons', 'POST /addons', 'PATCH /addons/:id', 'DELETE /addons/:id', 'GET /products', 'POST /products', 'PATCH /products/:id', 'DELETE /products/:id',
				'GET /reviews', 'PATCH /reviews/:id', 'DELETE /reviews/:id',
				'GET /tag-groups', 'PUT /products/:id/tags', 'POST /products/tags/bulk', 'PUT /categories/:id/tags', 'PUT /categories/:id/kind', 'GET /tags/coverage',
			]);
			const DEVELOPER_ONLY = ['POST /tables', 'DELETE /tables/:id', 'POST /table-connections', 'DELETE /table-connections/:id'];
			for (const listed of [...STAFF, ...DEVELOPER_ONLY]) assert.ok(routes.includes(listed), `${listed} is listed here but does not exist`);

			const guest = await customer('09357770001');
			const status = async (c: Client, route: string) => {
				const [method, path] = route.split(' ');
				const url = `/api/admin${path.replace(/:\w+/g, '0')}`;
				const body = {};
				const res = method === 'GET' ? c.get(url) : method === 'DELETE' ? c.del(url) : c[method.toLowerCase() as 'post' | 'put' | 'patch'](url, body);
				return (await res).status;
			};
			for (const route of routes) {
				assert.equal(await status(client(), route), 401, `${route} without signing in`);
				assert.equal(await status(guest, route), 401, `${route} as a customer`);
				if (!STAFF.has(route)) assert.equal(await status(staff, route), 403, `${route} as staff`);
			}
			for (const route of DEVELOPER_ONLY) assert.equal(await status(manager, route), 403, `${route} as the café's manager`);
		});

		test('one kind of session never works as another', async () => {
			const guest = await customer('09357770001');
			const userToken = guest.jar.get('userToken')!;
			const adminToken = staff.jar.get('adminToken')!;
			const device = staff.jar.get('adminDevice');
			assert.ok(device, 'the browser is remembered');
			for (const token of [userToken, device, 'x', `${adminToken.split('.').slice(0, 2).join('.')}.`]) {
				const c = client();
				c.jar.set('adminToken', token);
				assert.equal((await c.get('/api/admin/me')).status, 401);
				assert.equal((await c.get('/admin/table-qr')).status, 302);
			}
			for (const token of [adminToken, device]) {
				const c = client();
				c.jar.set('userToken', token);
				c.jar.set('guestToken', token);
				assert.equal((await c.get('/api/me')).json.user, null);
				assert.equal((await c.get('/api/reservations/profile/list')).status, 401);
			}
			// signed with no key at all («alg: none»)
			const [, payload] = adminToken.split('.');
			const c = client();
			c.jar.set('adminToken', `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${payload}.`);
			assert.equal((await c.get('/api/admin/me')).status, 401);
		});

		test('signing out of the panel ends that session everywhere, and only that one', async () => {
			const counter = await login('sec-staff', 'Night-Tea-42');
			const phone = await login('sec-staff', 'Night-Tea-42');
			const stolen = copyOf(phone);
			assert.equal((await stolen.get('/api/admin/me')).status, 200);
			assert.equal((await phone.post('/api/admin/logout')).status, 200);
			assert.equal((await stolen.get('/api/admin/me')).status, 401, 'a copy of the cookie is worth nothing now');
			assert.equal((await stolen.get('/admin/table-qr')).status, 302);
			assert.equal((await counter.get('/api/admin/me')).status, 200, 'the other device stays signed in');
			assert.equal((await phone.post('/api/admin/logout')).status, 200, 'twice is fine');
			assert.equal((await phone.post('/api/admin/login', { username: 'sec-staff', password: 'Night-Tea-42' })).status, 200);
			assert.equal((await phone.get('/api/admin/me')).status, 200, 'signing in again works at once');
		});

		test('a deactivated or signed-out admin’s live line ends', async () => {
			const { notifyCallsChanged } = await import('../src/services/waiter-call.service.js');
			const open = async (c: Client) => (await fetch(`${base}/api/admin/waiter-calls/stream`, { headers: { cookie: cookieOf(c) }, signal: AbortSignal.timeout(5000) })).body!.getReader();
			for (const end of [
				(c: Client) => c.post('/api/admin/logout'),
				() => dev.patch(`/api/admin/admins/${staffId}`, { isActive: false }),
			]) {
				const c = await login('sec-staff', 'Night-Tea-42');
				const line = await open(c);
				assert.equal((await end(c)).status, 200);
				const all = until(line);
				notifyCallsChanged();
				assert.doesNotMatch(await all, /event: changed/, 'the line ended without a word');
			}
			assert.equal((await dev.patch(`/api/admin/admins/${staffId}`, { isActive: true })).status, 200);
			staff = await login('sec-staff', 'Night-Tea-42');
		});

		test('two developers can not remove each other at the same moment', async () => {
			for (let round = 0; round < 5; round++) {
				const username = `sec-dev-${round}`;
				const id = (await dev.post('/api/admin/admins', { username, name: 'Dev 2', role: 'DEVELOPER', password: 'Night-Tea-42' })).json.admin.id;
				const other = await login(username, 'Night-Tea-42');
				const me = (await dev.get('/api/admin/me')).json.admin.id;
				const results = await Promise.all([
					dev.patch(`/api/admin/admins/${id}`, { isActive: false }),
					round % 2 ? other.del(`/api/admin/admins/${me}`) : other.patch(`/api/admin/admins/${me}`, { role: 'MAIN' }),
				]);
				assert.ok(results.every((r) => [200, 400, 401, 404, 409].includes(r.status)), results.map((r) => r.text).join());
				assert.ok((await prisma.adminUser.count({ where: { role: 'DEVELOPER', isActive: true } })) >= 1, `round ${round}: one developer is left`);
				// whoever is left puts things back
				if (!(await prisma.adminUser.findUnique({ where: { username: 'dev' } }))) {
					const { passwordHash } = (await prisma.adminUser.findUnique({ where: { username } }))!;
					await prisma.adminUser.create({ data: { username: 'dev', name: 'Dev', role: 'DEVELOPER', passwordHash } });
					const bcrypt = (await import('bcryptjs')).default;
					await prisma.adminUser.update({ where: { username: 'dev' }, data: { passwordHash: await bcrypt.hash('DevPass123', 10) } });
				}
				await prisma.adminUser.update({ where: { username: 'dev' }, data: { role: 'DEVELOPER', isActive: true } });
				await prisma.adminUser.delete({ where: { id } }).catch(() => {});
				dev = await login('dev', 'DevPass123');
			}
			const me = (await dev.get('/api/admin/me')).json.admin.id;
			assert.equal((await manager.del(`/api/admin/admins/${me}`)).status, 403);
		});

		test('easy passwords are refused wherever a password is set', async () => {
			for (const password of ['12345678', '۱۲۳۴۵۶۷۸', 'aaaaaaaa', 'Password123', 'sec-weak1234']) {
				assert.equal((await dev.post('/api/admin/admins', { username: 'sec-weak', name: 'x', role: 'SECONDARY', password })).status, 400, password);
				assert.equal((await dev.patch(`/api/admin/admins/${staffId}`, { username: 'sec-weak', password })).status, 400, password);
			}
			assert.equal((await staff.post('/api/admin/me/password', { currentPassword: 'Night-Tea-42', newPassword: 'sec-staff1' })).status, 400);
			assert.equal((await staff.get('/api/admin/me')).json.admin.username, 'sec-staff', 'nothing was changed by the refused ones');
		});

		test('SMS codes asked for at the same moment: one is sent', async () => {
			const phone = '09357770002';
			const answers = await Promise.all(Array.from({ length: 8 }, () => client().post('/api/otp/send', { phone, purpose: 'LOGIN' })));
			assert.deepEqual(answers.map((a) => a.status).sort(), [200, 429, 429, 429, 429, 429, 429, 429]);
			assert.equal(smsLog.filter((line) => line.includes(phone)).length, 1);
		});

		test('a forgotten name or a mistyped tracking code does not cost the SMS code; a used one is spent', async () => {
			const phone = '09357770003';
			const c = client();
			await c.post('/api/otp/send', { phone, purpose: 'LOGIN' });
			const code = lastOtp(phone);
			assert.equal((await c.post('/api/otp/verify', { phone, code, purpose: 'LOGIN' })).status, 400, 'a new account needs a name');
			// two right answers at the same moment: one signs in
			const both = await Promise.all([1, 2].map(() => client().post('/api/otp/verify', { phone, code, purpose: 'LOGIN', name: 'سارا' })));
			assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
			assert.equal((await c.post('/api/otp/verify', { phone, code, purpose: 'LOGIN', name: 'سارا' })).status, 400, 'used');

			await c.post('/api/otp/send', { phone, purpose: 'GUEST_ACCESS' });
			const guestCode = lastOtp(phone);
			for (let i = 0; i < 5; i++) {
				assert.equal((await c.post('/api/otp/verify', { phone, code: guestCode, purpose: 'GUEST_ACCESS', trackingCode: `RSV-${i}` })).status, 404);
			}
			assert.equal((await c.post('/api/otp/verify', { phone, code: guestCode, purpose: 'GUEST_ACCESS', trackingCode: 'RSV-6' })).status, 400, 'still five tries at most');
		});

		test('a deactivated customer can not sign in or change anything', async () => {
			const phone = '09357770004';
			const c = await customer(phone, 'قبلی');
			await prisma.user.update({ where: { phone }, data: { isActive: false } });
			assert.equal((await c.get('/api/me')).json.user, null, 'the open session ends');
			await prisma.otpCode.deleteMany({ where: { phone } });
			const again = client();
			await again.post('/api/otp/send', { phone, purpose: 'LOGIN' });
			assert.equal((await again.post('/api/otp/verify', { phone, code: lastOtp(phone), purpose: 'LOGIN', name: 'تازه' })).status, 403);
			assert.equal(again.jar.get('userToken'), undefined);
			assert.equal((await prisma.user.findUnique({ where: { phone } }))?.name, 'قبلی');
		});

		test('a booking is only for its owner, and a guest’s access ends when they sign out', async () => {
			const phone = '09357770005';
			const made = await dev.post('/api/admin/reservations/manual', {
				tableIds: [tables.a.id], date: tehranDate(6), startTime: '12:00', durationMinutes: 60, guestCount: 2, customerName: 'مهمان', customerPhone: phone,
			});
			assert.equal(made.status, 201, made.text);
			const { id, trackingCode } = made.json.reservation;
			const stranger = await customer('09357770001');
			const everyWay = async (c: Client) => [
				(await c.get(`/api/reservations/${id}`)).status,
				(await c.post(`/api/reservations/${id}/cancel`, {})).status,
				(await c.post(`/api/payments/${id}/request`, {})).status,
			];
			assert.deepEqual(await everyWay(client()), [403, 403, 403]);
			assert.deepEqual(await everyWay(stranger), [403, 403, 403]);
			assert.ok(!(await stranger.get('/api/reservations/profile/list')).json.reservations.some((r: { id: string }) => r.id === id));

			const guest = client();
			await guest.post('/api/otp/send', { phone, purpose: 'GUEST_ACCESS' });
			assert.equal((await guest.post('/api/otp/verify', { phone, code: lastOtp(phone), purpose: 'GUEST_ACCESS', trackingCode })).status, 200);
			const stolen = copyOf(guest);
			assert.equal((await stolen.get(`/api/reservations/${id}`)).status, 200);
			await guest.post('/api/logout');
			assert.deepEqual(await everyWay(stolen), [403, 403, 403]);
		});

		test('personal answers are never kept by a browser or a cache', async () => {
			const guest = await customer('09357770001');
			for (const [c, url] of [[dev, '/api/admin/users'], [dev, '/api/admin/me'], [guest, '/api/me'], [guest, '/api/reservations/profile/list'], [client(), '/api/reservations/x']] as const) {
				assert.equal((await c.get(url)).headers.get('cache-control'), 'no-store', url);
			}
			const users = (await dev.get('/api/admin/users')).json.users;
			assert.ok(users.length && users.every((u: object) => !('tokenVersion' in u)));
		});

		test('wrong passwords from strangers do not lock the owner out of their own browser', async () => {
			const { app } = await import('../src/app.js');
			const from = async (ip: string, password: string, cookie = '', username = 'sec-main') =>
				(
					await fetch(`${base}/api/admin/login`, {
						method: 'POST',
						headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, cookie },
						body: JSON.stringify({ username, password }),
					})
				).status;
			const device = `adminDevice=${manager.jar.get('adminDevice')}`;
			process.env.TEST_RATE_LIMITS = '1';
			app.set('trust proxy', 1);
			try {
				for (let i = 0; i < 10; i++) assert.equal(await from(`10.0.0.${i}`, 'wrong-guess'), 401);
				assert.equal(await from('10.0.1.1', 'Night-Tea-42'), 429, 'the account is closed to browsers it does not know');
				assert.equal(await from('10.0.1.2', 'Night-Tea-42', device), 200, 'the owner’s browser still gets in');
				// a known browser has its own limit, not a free pass
				for (let i = 0; i < 10; i++) assert.equal(await from(`10.0.2.${i}`, 'wrong-guess', device), 401);
				assert.equal(await from('10.0.3.1', 'Night-Tea-42', device), 429);
				// one IPv6 visitor who changes address on every try is still one visitor
				const v6 = [];
				for (let i = 0; i < 9; i++) v6.push(await from(`2001:db8:1:2::${i}`, 'x', '', `nobody-${i}`));
				assert.deepEqual(v6, [...Array(8).fill(401), 429]);
				const sms = [];
				for (let i = 0; i < 11; i++) {
					const res = await fetch(`${base}/api/otp/send`, {
						method: 'POST',
						headers: { 'content-type': 'application/json', 'x-forwarded-for': `2001:db8:9:9::${i}` },
						body: JSON.stringify({ phone: `0935666000${i % 10}`, purpose: i === 10 ? 'GUEST_ACCESS' : 'LOGIN' }),
					});
					sms.push(res.status);
				}
				assert.deepEqual(sms, [...Array(10).fill(200), 429]);
			} finally {
				delete process.env.TEST_RATE_LIMITS;
				app.set('trust proxy', false);
			}
		});
	});

	describe('attacks from outside (security)', () => {
		const send = (path: string, { headers = {}, body = '{}', method = 'POST' }: { headers?: Record<string, string>; body?: string | FormData; method?: string } = {}) =>
			fetch(base + path, { method, headers: { ...(typeof body === 'string' ? { 'content-type': 'application/json' } : {}), ...headers }, body });
		const asDev = () => ({ cookie: [...dev.jar].map(([k, v]) => `${k}=${v}`).join('; ') });
		interface Layer {
			route?: { path: string; methods: Record<string, boolean> };
			handle: { stack?: Layer[] };
		}
		const walk = (stack: Layer[], prefix: string): [string, string][] =>
			stack.flatMap((l) => (l.route ? Object.keys(l.route.methods).map((m): [string, string] => [m.toUpperCase(), prefix + l.route!.path]) : l.handle.stack ? walk(l.handle.stack, prefix) : []));

		test('another website can not send anything with a visitor’s browser', async () => {
			const review = JSON.stringify({ text: 'از سایت دیگر' });
			const refusals: Record<string, string>[] = [
				{ 'sec-fetch-site': 'cross-site' },
				{ 'sec-fetch-site': 'same-site' },
				{ origin: 'https://evil.example' },
				{ origin: 'null' },
				{ origin: `${base}.evil.example` },
			];
			for (const headers of refusals) {
				for (const path of ['/api/reviews', '/api/otp/send', '/api/admin/login', '/api/logout']) assert.equal((await send(path, { headers, body: review })).status, 403, `${path} ${JSON.stringify(headers)}`);
				const form = new FormData();
				form.append('image', await jpegFile(), 'photo.jpg');
				assert.equal((await send('/api/admin/upload', { headers: { ...headers, ...asDev() }, body: form })).status, 403);
				assert.equal((await send('/api/admin/settings', { method: 'PATCH', headers: { ...headers, ...asDev() } })).status, 403);
			}
			assert.equal(await prisma.review.count({ where: { text: 'از سایت دیگر' } }), 0);
			// the site itself, the address of APP_URL behind a proxy that hides it, and what is not a browser
			const { config } = await import('../src/config.js');
			for (const headers of [{ 'sec-fetch-site': 'same-origin' }, { origin: base }, { origin: new URL(config.appUrl).origin }, {}] as Record<string, string>[]) {
				assert.equal((await send('/api/admin/settings', { method: 'PATCH', headers: { ...headers, ...asDev() } })).status, 200, JSON.stringify(headers));
			}
			// links from other sites and the way back from the payment page still work
			for (const path of ['/', '/menu', '/api/payments/callback?Authority=x&Status=OK']) {
				const res = await fetch(base + path, { headers: { 'sec-fetch-site': 'cross-site' }, redirect: 'manual' });
				assert.ok(res.status < 400, `${path} ${res.status}`);
			}
		});

		test('broken input is refused on every route, never an internal error', async () => {
			const routers = [
				['../src/routes/auth.routes.js', 'authRouter', '/api'],
				['../src/routes/public.routes.js', 'publicRouter', '/api'],
				['../src/routes/menu.routes.js', 'menuRouter', '/api'],
				['../src/routes/recommender.routes.js', 'recommenderRouter', '/api'],
				['../src/routes/games.routes.js', 'gamesRouter', '/api'],
				['../src/routes/reservation.routes.js', 'reservationRouter', '/api/reservations'],
				['../src/routes/payment.routes.js', 'paymentRouter', '/api/payments'],
				['../src/routes/table-call.routes.js', 'tableCallRouter', ''],
				['../src/routes/admin.routes.js', 'adminRouter', '/api/admin'],
			];
			const routes = (await Promise.all(routers.map(async ([file, name, prefix]) => walk((await import(file))[name].stack, prefix)))).flat();
			assert.ok(routes.length > 90);
			const guest = await customer('09357770001');
			const cookie = [asDev().cookie, `userToken=${guest.jar.get('userToken')}`].join('; ');
			const failed: string[] = [];
			const go = async (method: string, path: string, body?: string) => {
				const res = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : body });
				if (res.status >= 500) failed.push(`${method} ${path} ${body?.slice(0, 80) ?? ''} → ${(await res.text()).slice(0, 200)}`);
				else await res.arrayBuffer();
			};
			const fields = 'name text phone username password code title price categoryId menuTypeId image ids status notes date startTime customerName tableIds addOnIds tags'.split(' ');
			for (const [method, route] of routes) {
				if (/stream|logout|me\/password/.test(route)) continue;
				for (const id of ['0', '%00', '%F0%9F', '99999999999999999999', '1e30', '-1', '__proto__']) await go(method, route.replace(/:\w+/g, id), '{}');
				const plain = route.replace(/:\w+/g, '2147483647');
				if (method === 'GET') {
					for (const query of ['limit=1e30', 'limit=1.5&offset=1.5', 'offset=1e30', 'page=1e30', 'page=99999999999', 'categoryId=1e30', 'categoryId[x]=1', 'date=%00', 'from=2026-02-31', 'q=%00', 'Authority=%00&Status=OK']) await go(method, `${plain}?${query}`);
				} else if (method !== 'DELETE') {
					for (const value of ['"a\\u0000b"', '"\\ud800"', '1e30', '{"not":null}', '[1e30]', '["\\u0000"]', '[[]]', 'null']) await go(method, plain, `{${fields.map((field) => `"${field}":${value}`).join()}}`);
					for (const body of ['[]', '{', '"x"', `${'['.repeat(12_000)}${']'.repeat(12_000)}`]) await go(method, plain, body);
				}
			}
			assert.deepEqual(failed, []);
			// one bad field in an otherwise right form
			for (const text of ['a\u0000b', 'a\ud800b']) {
				assert.equal((await client().post('/api/reviews', { text })).status, 400);
				assert.equal((await guest.patch('/api/me', { name: text })).status, 400);
				assert.equal((await dev.post('/api/admin/addons', { name: text, price: 1000 })).status, 400);
			}
			// half-spaces, emoji and right-to-left text are ordinary here
			assert.equal((await client().post('/api/reviews', { name: 'نیلوفر', text: 'خیلی‌خوب بود ☕️👨‍👩‍👧 100%' })).status, 201);
		});

		test('a broken body is not written to the log (it can hold a password)', async () => {
			const lines: unknown[] = [];
			const real = console.error;
			console.error = (...args: unknown[]) => lines.push(...args);
			try {
				const res = await send('/api/admin/login', { body: '{"username":"dev","password":"my-secret-pass"' });
				assert.equal(res.status, 400);
				assert.doesNotMatch(await res.text(), /my-secret/);
			} finally {
				console.error = real;
			}
			assert.deepEqual(lines, []);
		});

		test('a visitor can not send much; the panel can', async () => {
			const big = await send('/api/reviews', { body: JSON.stringify({ text: 'x'.repeat(40_000) }) });
			assert.equal(big.status, 413);
			assert.match(await big.text(), /حجم/);
			assert.notEqual((await send('/api/admin/game-decks', { headers: asDev(), body: JSON.stringify({ x: 'x'.repeat(200_000) }) })).status, 413);
		});

		test('what a visitor writes is text everywhere, never code', async () => {
			const attack = `</script><script>alert(1)</script><img src=x onerror=alert(1)>`;
			const row = await prisma.review.create({ data: { name: attack.slice(0, 40), text: attack, visible: true } });
			const category = await prisma.category.create({ data: { name: attack, menuTypeId: cafeTypeId } });
			const product = await prisma.product.create({ data: { name: attack, description: attack, price: 1000, categoryId: category.id } });
			try {
				for (const path of ['/feedback', '/menu', '/', '/menu?x=%3Cscript%3Ealert(1)%3C/script%3E', '/no-page-%3Cscript%3E']) {
					const res = await fetch(base + path);
					const html = await res.text();
					assert.ok(!html.includes('<script>alert'), path);
					assert.ok(!html.includes('<img src=x'), path);
					const policy = res.headers.get('content-security-policy') ?? '';
					assert.match(policy, /script-src 'self'(;|$)/, 'no inline scripts');
					assert.match(policy, /frame-ancestors 'none'/);
					assert.match(policy, /object-src 'none'/);
					assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
					assert.match(res.headers.get('permissions-policy') ?? '', /camera=\(\)/);
				}
				for (const path of ['/llms.txt', '/sitemap.xml']) {
					const res = await fetch(base + path);
					assert.match(res.headers.get('content-type') ?? '', path === '/llms.txt' ? /text\/plain/ : /xml/);
				}
				assert.ok(!(await (await fetch(`${base}/sitemap.xml`)).text()).includes('<script'));
			} finally {
				await prisma.review.delete({ where: { id: row.id } });
				await prisma.product.delete({ where: { id: product.id } });
				await prisma.category.delete({ where: { id: category.id } });
			}
		});

		test('uploads: only real photos of a sane size, and nothing beside them', async () => {
			const count = uploadedFiles().length;
			const upload = async (bytes: Uint8Array | string, type = 'image/png', extra?: [string, string]) => {
				const form = new FormData();
				if (extra) form.append(...extra);
				form.append('image', new Blob([typeof bytes === 'string' ? bytes : new Uint8Array(bytes)], { type }), '../../evil.php');
				return send('/api/admin/upload', { headers: asDev(), body: form });
			};
			const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
			assert.equal((await upload(svg, 'image/svg+xml')).status, 400);
			assert.equal((await upload(svg)).status, 400, 'called a png');
			assert.equal((await upload('GIF89a<script>alert(1)</script>', 'image/gif')).status, 400);
			// a few KB that unpack into 100 megapixels; and an animation whose frames add up to that
			const huge = await sharp({ create: { width: 10_000, height: 10_000, channels: 3, background: '#000' } }).png().toBuffer();
			assert.ok(huge.length < 1_000_000);
			assert.equal((await upload(huge)).status, 400);
			const [side, pages] = [1000, 80];
			const film = Buffer.alloc(side * side * 3 * pages);
			for (let i = 0; i < pages; i++) film.fill(255, (i * side + i * 9) * side * 3, (i * side + (i + 1) * 9) * side * 3);
			const animation = await sharp(film, { limitInputPixels: false, raw: { width: side, height: side * pages, channels: 3, pageHeight: side } }).gif().toBuffer();
			assert.equal((await sharp(animation, { animated: true, limitInputPixels: false }).metadata()).pages, pages);
			assert.equal((await upload(animation, 'image/gif')).status, 400);
			const photo = new Uint8Array(await (await jpegFile(200, 200)).arrayBuffer());
			assert.equal((await upload(photo, 'image/jpeg', ['name', 'x'.repeat(1000)])).status, 400, 'an extra field');
			assert.equal(uploadedFiles().length, count, 'nothing was kept');
			// several at once still all work, and the sent name is never used
			const saved = await Promise.all([1, 2, 3].map(async () => JSON.parse(await (await upload(photo, 'image/jpeg')).text()) as { filename: string }));
			for (const { filename } of saved) assert.match(filename, /^temp-\d+-\d+\.webp$/);
			for (const path of ['/uploads/products/..%2f..%2f.env', '/uploads/thumbs/..%2f..%2fpackage.json', '/uploads/products/%2e%2e/%2e%2e/package.json', '/.env', '/..%2f.env', '/package.json']) {
				assert.equal((await fetch(base + path)).status, 404, path);
			}
		});

		test('reviews: a second tap is one review, and the waiting list has an end', async () => {
			const { REVIEWS_WAITING_MAX } = await import('../src/routes/menu.routes.js');
			const c = client();
			const first = await c.post('/api/reviews', { name: 'دو بار', text: 'یک نظر' });
			const second = await c.post('/api/reviews', { name: 'دو بار', text: 'یک نظر' });
			assert.deepEqual([first.status, second.status], [201, 201]);
			assert.equal(first.json.id, second.json.id);
			assert.notEqual((await c.post('/api/reviews', { name: 'یک نفر دیگر', text: 'یک نظر' })).json.id, first.json.id);
			await prisma.review.createMany({ data: Array.from({ length: REVIEWS_WAITING_MAX }, (_, i) => ({ name: 'flood', text: `${i}`, visible: false })) });
			assert.equal((await c.post('/api/reviews', { text: 'جا نیست' })).status, 429);
			await prisma.review.deleteMany({ where: { name: 'flood' } });
			assert.equal((await c.post('/api/reviews', { text: 'حالا جا هست' })).status, 201);
		});

		test('a flood of pages: a ceiling for one address, for the statistics too', async () => {
			const { app } = await import('../src/app.js');
			const { VISITORS_PER_ADDRESS } = await import('../src/middleware/site-visit.js');
			const visit = (ip: string, agent: string, path = '/') => fetch(base + path, { headers: { 'x-forwarded-for': ip, 'user-agent': agent } }).then(async (res) => (await res.arrayBuffer(), res.status));
			const visitors = () => prisma.siteVisit.count();
			app.set('trust proxy', 1);
			try {
				const before = await visitors();
				await Promise.all([visit('10.9.0.2', 'same'), visit('10.9.0.2', 'same', '/menu'), visit('10.9.0.2', 'other')]);
				for (let i = 0; i < VISITORS_PER_ADDRESS + 50; i += 25) await Promise.all(Array.from({ length: 25 }, (_, n) => visit('10.9.0.1', `made up ${i + n}`)));
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.equal((await visitors()) - before, VISITORS_PER_ADDRESS + 2);

				process.env.TEST_RATE_LIMITS = '1';
				const answers: number[] = [];
				for (let i = 0; i < 620; i += 20) answers.push(...(await Promise.all(Array.from({ length: 20 }, () => visit('10.9.0.3', 'x', '/menu')))));
				assert.equal(answers.filter((status) => status === 200).length, 600);
				assert.equal(answers.filter((status) => status === 429).length, 20);
				assert.equal(await visit('10.9.0.4', 'x', '/menu'), 200, 'everyone else goes on');
				assert.notEqual(await visit('10.9.0.3', 'x', '/images/hero.webp'), 429, 'files are not counted');
			} finally {
				delete process.env.TEST_RATE_LIMITS;
				app.set('trust proxy', false);
			}
			// an address made to keep the server busy
			const { findPage } = await import('../src/web/pages.js');
			const started = performance.now();
			for (let i = 0; i < 20; i++) assert.equal(findPage(`${'/'.repeat(15_000)}x`), undefined);
			assert.ok(performance.now() - started < 200);
			assert.equal(findPage('/menu///')?.path, '/menu');
			assert.equal(findPage('///')?.path, '/');
		});

		test('the waiter is called once, however many requests come at the same moment', async () => {
			const { createCall, replaceAllCodes, tablesWithCodes } = await import('../src/services/waiter-call.service.js');
			const [table] = await tablesWithCodes();
			await prisma.waiterCall.deleteMany({ where: { tableId: table.id } });
			const hours = await prisma.workingHour.findMany();
			await prisma.workingHour.updateMany({ data: { opensAt: '00:00', closesAt: '24:00', isClosed: false } });
			try {
				const results = await Promise.all(Array.from({ length: 10 }, () => createCall(table.id, 'WAITER')));
				assert.ok(results.every((r) => r.ok));
				assert.equal(await prisma.waiterCall.count({ where: { tableId: table.id } }), 1);
			} finally {
				await prisma.waiterCall.deleteMany({ where: { tableId: table.id } });
				for (const { dayOfWeek, opensAt, closesAt, isClosed } of hours) await prisma.workingHour.update({ where: { dayOfWeek }, data: { opensAt, closesAt, isClosed } });
			}
			// and two presses of «کد تازه» at once both work
			const counts = await Promise.all([replaceAllCodes(), replaceAllCodes(), replaceAllCodes()]);
			assert.equal(await prisma.tableCallCode.count(), counts[0]);
		});
	});

	describe('money and bookings (security)', () => {
		let day = 0;
		/** A free afternoon of its own for each booking here: the tables by day and hour. */
		const slot = () => {
			const n = day++;
			return { date: tehranDate(3 + (n % 10)), startTime: `${String(9 + 3 * Math.floor(n / 10)).padStart(2, '0')}:00`, durationMinutes: 60 };
		};
		let number = 0;
		const newCustomer = () => customer(`09367${String(++number).padStart(6, '0')}`);
		const hold = async (c: Client, when = slot(), extra: object = {}) => {
			const res = await c.post('/api/reservations/hold', { tableIds: [tables.b.id], ...when, guestCount: 2, customerName: 'پول', ...extra });
			assert.equal(res.status, 201, res.text);
			return res.json.reservation as { id: string; totalAmount: number; customerPhone: string; trackingCode: string };
		};
		const toGateway = async (c: Client, id: string): Promise<string> => {
			const res = await c.post(`/api/payments/${id}/request`);
			assert.equal(res.status, 200, res.text);
			return res.json.paymentUrl.split('/').pop();
		};
		const back = async (authority: string, status = 'OK') => (await client().get(`/api/payments/callback?Authority=${authority}&Status=${status}`)).headers.get('location') ?? '';
		const now = async (id: string) => (await prisma.reservation.findUnique({ where: { id }, include: { payments: { orderBy: { createdAt: 'asc' } }, invoice: true } }))!;
		const sms = (phone: string, type: string) => smsLog.filter((line) => line.includes(phone) && line.includes(`[${type}]`)).length;
		const notPaid = { data: [], errors: { code: -51, message: 'Session is not valid, session is not active paid try.' } };
		const later = async () => (await import('../src/services/payment.service.js')).reconcilePayments(new Date(Date.now() + 10 * 60_000));

		before(async () => {
			await prisma.reservation.deleteMany({});
			await prisma.closure.deleteMany({});
			await prisma.workingHour.updateMany({ data: { opensAt: '09:00', closesAt: '21:00', isClosed: false } });
		});

		test('the price is the café’s, whatever the browser sends, and the gateway is asked and checked with that same price', async () => {
			const c = await newCustomer();
			const r = await hold(c, slot(), { totalAmount: 1, pricePerGuest: 1, paidAmount: 999999, status: 'CONFIRMED', decorationAmount: -100000, amount: 1, source: 'ADMIN_MANUAL' });
			assert.equal(r.totalAmount, 200000);
			assert.equal((await now(r.id)).status, 'HOLD');
			gateway.calls.length = 0;
			const authority = (await c.post(`/api/payments/${r.id}/request`, { amount: 1 })).json.paymentUrl.split('/').pop();
			await back(`${authority}&amount=1`);
			assert.deepEqual(gateway.calls.map((x) => [x.url, x.amount, x.currency]), [['request.json', 200000, 'IRT'], ['verify.json', 200000, 'IRT']]);
			for (const guestCount of [0, -2, 1.5, '2; drop', 51]) assert.equal((await c.post('/api/reservations/hold', { tableIds: [tables.b.id], ...slot(), guestCount, customerName: 'x' })).status, 400);
			// a price typed with a few zeros too many: a clear answer, not an internal error
			await dev.patch('/api/admin/settings', { pricePerGuest: 100000000 });
			await prisma.cafeTable.update({ where: { id: tables.b.id }, data: { maxGuests: 50 } });
			try {
				assert.equal((await c.post('/api/reservations/hold', { tableIds: [tables.b.id], ...slot(), guestCount: 40, customerName: 'x' })).status, 400);
			} finally {
				await dev.patch('/api/admin/settings', { pricePerGuest: 100000 });
				await prisma.cafeTable.update({ where: { id: tables.b.id }, data: { maxGuests: 4 } });
			}
		});

		test('writing «paid» in the address confirms nothing', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			const authority = await toGateway(c, r.id);
			gateway.answers.set(`verify.json ${authority}`, notPaid);
			assert.match(await back(authority), /result=fail/);
			for (const fake of ['', 'x', `${authority}x`, r.id]) assert.match(await back(fake), /result=fail/);
			await c.get(`/reserve/payment?id=${r.id}&result=success`);
			const after = await now(r.id);
			assert.equal(after.status, 'HOLD');
			assert.equal(after.paidAmount, 0);
			assert.equal(after.invoice, null);
			// the same page paid after all
			gateway.answers.delete(`verify.json ${authority}`);
			assert.match(await back(authority), /result=success/);
		});

		test('one table, one hour, many customers at the same moment: one gets it', async () => {
			for (let round = 0; round < 3; round++) {
				const when = slot();
				const customers = [];
				for (let i = 0; i < 8; i++) customers.push(await newCustomer());
				const answers = await Promise.all(customers.map((c) => c.post('/api/reservations/hold', { tableIds: [tables.b.id], ...when, guestCount: 2, customerName: 'هم‌زمان' })));
				assert.equal(answers.filter((a) => a.status === 201).length, 1, answers.map((a) => a.status).join());
				assert.ok(answers.every((a) => [201, 400, 409].includes(a.status)), answers.map((a) => a.text).join());
			}
			// and one customer in eight tabs keeps one table, not eight
			const c = await newCustomer();
			await Promise.all(Array.from({ length: 8 }, () => c.post('/api/reservations/hold', { tableIds: [tables.b.id], ...slot(), guestCount: 2, customerName: 'هشت' })));
			const me = (await c.get('/api/me')).json.user.id;
			assert.ok((await prisma.reservation.count({ where: { userId: me, status: 'HOLD' } })) <= 1);
		});

		test('the way back from the gateway opened five times at once: one booking, one invoice, one SMS', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			const authority = await toGateway(c, r.id);
			const results = await Promise.all(Array.from({ length: 5 }, () => back(authority)));
			assert.ok(results.every((x) => /result=(success|review)/.test(x)), results.join());
			const after = await now(r.id);
			assert.equal(after.status, 'CONFIRMED');
			assert.deepEqual(after.payments.map((p) => p.status), ['PAID']);
			assert.equal(after.refundStatus, 'NONE');
			assert.ok(after.invoice);
			assert.equal(sms(r.customerPhone, 'CONFIRMATION'), 1);
		});

		test('a late payment and someone else’s hold at the same moment never share the table', async () => {
			for (let round = 0; round < 4; round++) {
				const when = slot();
				const [late, other] = [await newCustomer(), await newCustomer()];
				const r = await hold(late, when);
				const authority = await toGateway(late, r.id);
				await prisma.reservation.update({ where: { id: r.id }, data: { status: 'EXPIRED' } });
				await Promise.all([back(authority), other.post('/api/reservations/hold', { tableIds: [tables.b.id], ...when, guestCount: 2, customerName: 'دیگری' })]);
				const { status, startAt } = await now(r.id);
				const others = await prisma.reservation.count({ where: { id: { not: r.id }, startAt, status: { in: ['HOLD', 'CONFIRMED'] }, tables: { some: { tableId: tables.b.id } } } });
				assert.ok(!(status === 'CONFIRMED' && others), 'both have the table');
				assert.ok(status === 'CONFIRMED' || status === 'PAYMENT_REVIEW', `the money is never forgotten (${status})`);
			}
		});

		test('a booking the café cancelled is not confirmed by a payment, however often its address is opened', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			const authority = await toGateway(c, r.id);
			assert.equal((await dev.patch(`/api/admin/reservations/${r.id}/status`, { status: 'CANCELLED' })).status, 200);
			for (let i = 0; i < 3; i++) assert.match(await back(authority), /result=review/);
			assert.equal((await now(r.id)).status, 'PAYMENT_REVIEW');
			assert.equal(sms(r.customerPhone, 'CONFIRMATION'), 0);
			// cancelled again: the money is owed. Another payment that arrives now is owed too, and does not open it again
			const second = await prisma.payment.create({ data: { reservationId: r.id, amount: 200000, status: 'FAILED', method: 'ZARINPAL', provider: 'zarinpal', authority: `${authority}2` } });
			await dev.patch(`/api/admin/reservations/${r.id}/status`, { status: 'CANCELLED' });
			assert.match(await back(second.authority!), /result=duplicate/);
			const after = await now(r.id);
			assert.equal(after.status, 'CANCELLED');
			assert.equal(after.refundStatus, 'PENDING');
			assert.deepEqual(after.payments.map((p) => p.status), ['REFUND_PENDING', 'REFUND_PENDING']);
		});

		test('an unpaid address opened again and again sends one SMS, and stops asking the gateway', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			const authority = await toGateway(c, r.id);
			gateway.answers.set(`verify.json ${authority}`, notPaid);
			for (let i = 0; i < 6; i++) await back(authority);
			assert.equal(sms(r.customerPhone, 'NOT_CONFIRMED'), 1);
			gateway.calls.length = 0;
			process.env.TEST_RATE_LIMITS = '1';
			try {
				for (let i = 0; i < 30; i++) await back(authority);
			} finally {
				delete process.env.TEST_RATE_LIMITS;
			}
			assert.equal(gateway.calls.length, 20);
		});

		test('an unclear answer of the gateway is never told as «failed»: it waits for a check', async () => {
			const unclear: [string, object | string][] = [
				['too many requests', { data: [], errors: { code: -12, message: 'Too many attempts' } }],
				['wrong merchant', { data: [], errors: [{ code: -10 }] }],
				['nothing in it', {}],
				['an error page', '<html>502</html>'],
				['no answer', 'down'],
			];
			for (const [name, answer] of unclear) {
				const c = await newCustomer();
				const r = await hold(c);
				const authority = await toGateway(c, r.id);
				gateway.answers.set(`verify.json ${authority}`, answer);
				assert.match(await back(authority), /result=review/, name);
				assert.equal((await now(r.id)).status, 'PAYMENT_REVIEW', name);
				assert.equal(sms(r.customerPhone, 'NOT_CONFIRMED'), 0, name);
				// the gateway is back: the table is free again if nothing was paid, the booking stands if it was
				gateway.answers.delete(`verify.json ${authority}`);
				const paid = name !== 'no answer';
				gateway.answers.set(`inquiry.json ${authority}`, { data: { code: 100, status: paid ? 'PAID' : 'FAILED' }, errors: [] });
				await later();
				const after = await now(r.id);
				assert.equal(after.status, paid ? 'CONFIRMED' : 'HOLD', name);
				assert.equal(after.payments[0].status, paid ? 'PAID' : 'FAILED', name);
			}
		});

		test('a customer who paid and closed the page: the payment is found and the booking confirmed', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			const authority = await toGateway(c, r.id);
			await later();
			assert.equal((await now(r.id)).status, 'HOLD', 'still on the bank’s page: left alone');
			// the hold ran out meanwhile, as it does
			const { expireOldHolds } = await import('../src/services/availability.service.js');
			await prisma.reservation.update({ where: { id: r.id }, data: { holdExpiresAt: new Date(Date.now() - 1000) } });
			await expireOldHolds();
			assert.equal((await now(r.id)).payments[0].status, 'FAILED');
			gateway.answers.set(`inquiry.json ${authority}`, { data: { code: 100, status: 'PAID' }, errors: [] });
			const rounds = await Promise.all([later(), later()]);
			await later();
			const after = await now(r.id);
			assert.equal(after.status, 'CONFIRMED', rounds.join());
			assert.equal(after.payments[0].status, 'PAID');
			assert.ok(after.invoice);
			assert.equal(sms(r.customerPhone, 'CONFIRMATION'), 1);
		});

		test('found too late: the table is taken or the hour has passed, so a manager decides', async () => {
			const when = slot();
			const [late, other] = [await newCustomer(), await newCustomer()];
			const r = await hold(late, when);
			const first = await toGateway(late, r.id);
			await prisma.reservation.update({ where: { id: r.id }, data: { status: 'EXPIRED' } });
			const taken = await hold(other, when);
			const gone = await hold(await newCustomer());
			const second = await prisma.payment.update({ where: { id: (await now(gone.id)).payments[0].id }, data: { authority: `${first}9` } });
			await prisma.reservation.update({ where: { id: gone.id }, data: { status: 'EXPIRED', startAt: new Date(Date.now() - 60_000) } });
			for (const authority of [first, second.authority]) gateway.answers.set(`inquiry.json ${authority}`, { data: { code: 100, status: 'PAID' }, errors: [] });
			await later();
			await later();
			for (const id of [r.id, gone.id]) {
				const after = await now(id);
				assert.equal(after.status, 'PAYMENT_REVIEW');
				assert.equal(after.payments[0].status, 'REVIEW');
			}
			assert.equal((await now(taken.id)).status, 'HOLD');
		});

		test('an abandoned payment is asked about until the gateway says no, then never again', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			const authority = await toGateway(c, r.id);
			gateway.answers.set(`inquiry.json ${authority}`, { data: { code: 100, status: 'FAILED' }, errors: [] });
			await later();
			gateway.calls.length = 0;
			await later();
			assert.ok(!gateway.calls.some((x) => x.authority === authority));
			assert.equal((await now(r.id)).status, 'HOLD', 'the customer may still try again');
			assert.match(await back(await toGateway(c, r.id)), /result=success/);
		});

		test('money back: owed once, however many ask at once, and never with a payment still undecided', async () => {
			const c = await newCustomer();
			const r = await hold(c);
			await back(await toGateway(c, r.id));
			const both = await Promise.all([c.post(`/api/reservations/${r.id}/cancel`, {}), c.post(`/api/reservations/${r.id}/cancel`, {}), dev.patch(`/api/admin/reservations/${r.id}/status`, { status: 'CANCELLED' })]);
			assert.equal(both.filter((x) => x.status === 200).length, 1, both.map((x) => x.status).join());
			assert.equal(sms(r.customerPhone, 'CANCELLATION'), 1);
			assert.equal((await now(r.id)).refundStatus, 'PENDING');
			const paidBack = await Promise.all([1, 2, 3].map(() => dev.post(`/api/admin/reservations/${r.id}/refund-done`, {})));
			assert.equal(paidBack.filter((x) => x.status === 200).length, 1);
			assert.deepEqual((await now(r.id)).payments.map((p) => p.status), ['REFUNDED']);

			await prisma.reservation.update({ where: { id: r.id }, data: { status: 'PAYMENT_REVIEW', refundStatus: 'PENDING' } });
			await prisma.payment.create({ data: { reservationId: r.id, amount: 200000, status: 'REVIEW', method: 'ZARINPAL', provider: 'zarinpal' } });
			assert.equal((await dev.post(`/api/admin/reservations/${r.id}/refund-done`, {})).status, 409);
			assert.ok((await now(r.id)).payments.some((p) => p.status === 'REVIEW'), 'still waiting for a decision');
		});
	});
});
