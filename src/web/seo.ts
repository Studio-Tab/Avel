import express from 'express';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BRAND } from '../brand.js';
import { config } from '../config.js';
import { prisma } from '../lib/prisma.js';
import { publicMenu, publicWorkingHours, type PublicMenu } from '../services/site-data.service.js';
import { PROJECT_ROOT } from '../lib/paths.js';
import { PLACEHOLDER_IMAGE, PRODUCTS_URL } from '../lib/uploads.js';
import { getGamesStatus } from '../services/games.service.js';

// What search engines, link previews and phones expect from a website, made from src/brand.ts and the panel's
// data (nothing here is written by hand per café):
//
//   /robots.txt              everything but the panel and the API may be read (a guest's own pages say «noindex»)
//   /sitemap.xml             the public pages (the games page only while it is switched on), with the menu's photos
//   /llms.txt                the café in plain text for AI assistants: address, hours, pages and the menu with prices
//                            (the form of llmstxt.org)
//   /site.webmanifest        «add to home screen»: name, colours, icons
//   /icons/icon-192.png …    the app icons, drawn from the logo's mark (client/public/images/brand/mark.svg)
//   /apple-touch-icon.png    the icon an iPhone uses
//   /favicon.ico             browsers ask for it on their own: the same mark, so no 404 in the logs
//   /og-image.png            the picture of a link shared in Telegram, WhatsApp, …: the logo on the café's brown
//
// and, in every page's <head> (seoHead, added when the page is served): the description, the canonical address,
// the link-preview tags (Open Graph), «noindex» for the private pages, and on the home page the café's details as
// structured data (schema.org: address, phone, map pin, opening hours, menu, booking page). The menu page gets the
// whole menu with its prices the same way.
//
// The text of the pages is in their HTML too: the server draws them (src/web/frontend.ts).

/** The site's address, as set in APP_URL (no trailing slash): canonical links and the sitemap need full URLs. */
const origin = () => config.appUrl.replace(/\/+$/, '');

interface PageMeta {
	/** The tab, the search result and the link preview: replaces the <title> of the page's own HTML. */
	title: string;
	/** The page's name in a list of links. */
	label: string;
	description: string;
	/** Public page: indexed and in the sitemap. */
	index: boolean;
}

/** «تبریز» (the first part of the address). */
const CITY = BRAND.contact.addressLines[0].split('،')[0].trim();

/** Each page's search snippet. Pages not listed (the panel) are never indexed. */
export const PAGE_META: Readonly<Record<string, PageMeta>> = {
	'/': {
		title: `${BRAND.cafeFa} ${CITY} | منو، ساعت کاری و رزرو میز`,
		label: BRAND.cafeFa,
		description: `${BRAND.cafeFa} در ${BRAND.contact.addressLines[0]}: معرفی فضا، ساعت کاری، آدرس و رزرو آنلاین میز.`,
		index: true,
	},
	'/menu': {
		title: `منوی ${BRAND.cafeFa} با قیمت`,
		label: 'منو',
		description: `منوی کامل ${BRAND.cafeFa} با قیمت: قهوه، نوشیدنی، کیک، صبحانه و غذا؛ با «انتخاب برای من» برای پیدا کردن سفارش مناسب.`,
		index: true,
	},
	'/feedback': {
		title: `نظرات مهمان‌های ${BRAND.cafeFa}`,
		label: 'نظرات',
		description: `نظر مهمان‌ها درباره‌ی ${BRAND.cafeFa} را بخوانید و نظر خودتان را بنویسید.`,
		index: true,
	},
	'/games': {
		title: `بازی‌های دورهمی ${BRAND.cafeFa}`,
		label: 'بازی‌ها',
		description: `بازی‌های دورهمی با یک گوشی در ${BRAND.cafeFa}: جاسوس، کلمات ممنوعه، پانتومیم، گوشی رو پیشونی، مافیا، شطرنج و بیشتر.`,
		index: true,
	},
	'/reserve': {
		title: `رزرو آنلاین میز در ${BRAND.cafeFa}`,
		label: 'رزرو میز',
		description: `رزرو آنلاین میز در ${BRAND.cafeFa}: روز و ساعت را انتخاب کنید، میز را روی نقشه‌ی کافه ببینید و پرداخت کنید.`,
		index: true,
	},
	// a guest's own payment and invoice: empty for anybody else, so not for search results
	'/reserve/payment': { title: `پرداخت رزرو · ${BRAND.nameFa}`, label: 'پرداخت رزرو', description: `پرداخت رزرو میز ${BRAND.cafeFa}.`, index: false },
	'/reserve/invoice': { title: `فاکتور رزرو · ${BRAND.nameFa}`, label: 'فاکتور رزرو', description: `فاکتور رزرو میز ${BRAND.cafeFa}.`, index: false },
	'/reserve/profile': { title: `ورود به حساب · ${BRAND.cafeFa}`, label: 'حساب من', description: `ورود به حساب کاربری ${BRAND.cafeFa} با شماره موبایل: رزروها، فاکتورها و اطلاعات حساب.`, index: true },
	'/reserve/track': { title: `پیگیری رزرو میز · ${BRAND.cafeFa}`, label: 'پیگیری رزرو', description: `با کد پیگیری و شماره موبایل، وضعیت رزرو میزت در ${BRAND.cafeFa} را ببین.`, index: true },
};

/** JSON for a <script>: «</» inside it would end the tag early. */
export const jsonForScript = (data: unknown) => JSON.stringify(data).replace(/</g, '\\u003c');

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** «09147776655» → «+989147776655» (schema.org wants the international form). */
const internationalPhone = (phone: string) => (phone.startsWith('0') ? `+98${phone.slice(1)}` : phone);

const SCHEMA_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let jsonLdCache: { at: number; value: Promise<string> } | null = null;

/** The structured data, kept for a minute (the home page would otherwise read the hours on every visit). */
function cafeJsonLd(): Promise<string> {
	if (!jsonLdCache || Date.now() - jsonLdCache.at > 60_000) jsonLdCache = { at: Date.now(), value: buildCafeJsonLd() };
	return jsonLdCache.value;
}

/** The café as schema.org data (Google's business panel, maps): with the opening hours of the panel. */
async function buildCafeJsonLd(): Promise<string> {
	const site = origin();
	let hours: object[] = [];
	try {
		const days = await publicWorkingHours();
		hours = days
			.filter((d) => !d.isClosed)
			.map((d) => ({
			'@type': 'OpeningHoursSpecification',
			dayOfWeek: SCHEMA_DAYS[d.dayOfWeek],
			opens: d.opensAt,
			closes: d.closesAt === '24:00' ? '23:59' : d.closesAt,
		}));
	} catch {
		// no database at hand: the page is served without the hours
	}
	const data = {
		'@context': 'https://schema.org',
		'@type': 'CafeOrCoffeeShop',
		name: BRAND.cafeFa,
		alternateName: BRAND.searchNames,
		url: `${site}/`,
		logo: `${site}/icons/icon-512.png`,
		image: `${site}/og-image.png`,
		telephone: internationalPhone(BRAND.contact.phone),
		address: {
			'@type': 'PostalAddress',
			streetAddress: [...BRAND.contact.addressLines[0].split('،').slice(1).map((s) => s.trim()), ...BRAND.contact.addressLines.slice(1)].join('، '),
			addressLocality: CITY,
			addressCountry: 'IR',
		},
		geo: { '@type': 'GeoCoordinates', latitude: BRAND.contact.location.lat, longitude: BRAND.contact.location.lng },
		hasMap: `https://www.google.com/maps?q=${BRAND.contact.location.lat},${BRAND.contact.location.lng}`,
		menu: `${site}/menu`,
		acceptsReservations: `${site}/reserve`,
		servesCuisine: ['قهوه', 'کافه'],
		...(hours.length ? { openingHoursSpecification: hours } : {}),
		...(BRAND.contact.instagram ? { sameAs: [BRAND.contact.instagram] } : {}),
	};
	return jsonForScript(data);
}

// ─── the menu ────────────────────────────────────────────────────────────────

interface MenuSection {
	name: string;
	items: PublicMenu['products'];
}

/** The menu as the page shows it: category by category, in the order of the tabs. */
function menuSections({ menuTypes, categories, products }: PublicMenu): MenuSection[] {
	return menuTypes
		.flatMap((type) => categories.filter((c) => c.menuTypeId === type.id))
		.map((c) => ({ name: c.name, items: products.filter((p) => p.categoryId === c.id) }))
		.filter((section) => section.items.length > 0);
}

const photoUrl = (image: string) => (image && image !== PLACEHOLDER_IMAGE ? `${origin()}${PRODUCTS_URL}${encodeURIComponent(image)}` : '');

function menuJsonLd(sections: MenuSection[]): string {
	const site = origin();
	return jsonForScript({
		'@context': 'https://schema.org',
		'@type': 'Menu',
		name: PAGE_META['/menu'].title,
		url: `${site}/menu`,
		inLanguage: 'fa',
		hasMenuSection: sections.map((section) => ({
			'@type': 'MenuSection',
			name: section.name,
			hasMenuItem: section.items.map((item) => ({
				'@type': 'MenuItem',
				name: item.name,
				...(item.description ? { description: item.description } : {}),
				...(photoUrl(item.image) ? { image: photoUrl(item.image) } : {}),
				// the site counts in tomans; the currency code of Iran is the rial
				// (a price of 0 is one the café has not filled in yet: left out rather than shown as free)
				...(item.price > 0
					? { offers: { '@type': 'Offer', price: item.price * 10, priceCurrency: 'IRR', availability: `https://schema.org/${item.isAvailable ? 'InStock' : 'OutOfStock'}` } }
					: {}),
			})),
		})),
	});
}

/** Where a page stands on the site («کافه آوِل › منو» in a search result). */
function breadcrumbJsonLd(pagePath: string): string {
	const site = origin();
	const trail = pagePath === '/reserve/track' || pagePath === '/reserve/profile' ? ['/', '/reserve', pagePath] : ['/', pagePath];
	return jsonForScript({
		'@context': 'https://schema.org',
		'@type': 'BreadcrumbList',
		itemListElement: trail.map((p, i) => ({ '@type': 'ListItem', position: i + 1, name: PAGE_META[p].label, item: `${site}${p}` })),
	});
}

/** The fonts of the first screen of a page. */
function pageFonts(pagePath: string): string[] {
	if (pagePath.startsWith('/admin')) return ['Estedad/estedad-arabic-wght-normal.woff2'];
	const site = ['Baloo_Bhaijaan_2/baloo-bhaijaan-2-persian.woff2', 'Lora/lora.woff2'];
	return pagePath === '/reserve' ? ['Estedad/estedad-arabic-wght-normal.woff2', ...site] : site;
}

/** The tags added to a page's <head> (before the page's own): see the list at the top of this file. */
export async function seoHead(pagePath: string, menu?: PublicMenu): Promise<string> {
	const meta = PAGE_META[pagePath];
	const site = origin();
	const common = [
		// asked for right away (the browser otherwise learns of them only from the stylesheet), so the text is drawn
		// in its own font from the start instead of jumping when the font arrives
		...pageFonts(pagePath).map((font) => `<link rel="preload" href="/fonts/${font}" as="font" type="font/woff2" crossorigin />`),
		`<link rel="manifest" href="/site.webmanifest" />`,
		`<link rel="apple-touch-icon" href="/apple-touch-icon.png" />`,
		`<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png" />`,
	];
	// the panel and the 404 page say «noindex» in their own HTML
	if (!meta) return common.join('\n\t\t');
	const url = `${site}${pagePath === '/' ? '/' : pagePath}`;
	const tags = [
		...common,
		`<meta name="description" content="${escapeHtml(meta.description)}" />`,
		meta.index ? `<link rel="canonical" href="${url}" />` : `<meta name="robots" content="noindex, follow" />`,
		`<meta property="og:type" content="website" />`,
		`<meta property="og:site_name" content="${escapeHtml(BRAND.cafeFa)}" />`,
		`<meta property="og:locale" content="fa_IR" />`,
		`<meta property="og:title" content="${escapeHtml(meta.title)}" />`,
		`<meta property="og:description" content="${escapeHtml(meta.description)}" />`,
		`<meta property="og:url" content="${url}" />`,
		`<meta property="og:image" content="${site}/og-image.png" />`,
		`<meta property="og:image:width" content="1200" />`,
		`<meta property="og:image:height" content="630" />`,
		`<meta name="twitter:card" content="summary_large_image" />`,
	];
	if (pagePath === '/') tags.push(`<script type="application/ld+json">${await cafeJsonLd()}</script>`);
	else if (meta.index) tags.push(`<script type="application/ld+json">${breadcrumbJsonLd(pagePath)}</script>`);
	if (menu?.products.length) tags.push(`<script type="application/ld+json">${menuJsonLd(menuSections(menu))}</script>`);
	return tags.join('\n\t\t');
}

/** The page's HTML with the SEO tags (`menu`: the menu page's): its own title and description (if any) are replaced by the ones above. */
export async function withSeo(html: string, pagePath: string, menu?: PublicMenu): Promise<string> {
	const head = await seoHead(pagePath, menu);
	const meta = PAGE_META[pagePath];
	const cleaned = meta
		? html.replace(/\s*<meta name="description"[^>]*>/i, '').replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeHtml(meta.title)}</title>`)
		: html;
	// functions, not strings: a «$&» in a product's name would otherwise be read as a replacement pattern
	return cleaned.replace(/<\/head>/i, () => `\t${head}\n\t</head>`);
}

// ─── the files ───────────────────────────────────────────────────────────────

export const seoRouter = express.Router();

seoRouter.get('/robots.txt', (_req, res) => {
	res.type('text/plain').send(
		[
			'User-agent: *',
			'Allow: /',
			'Disallow: /admin',
			'Disallow: /api/',
			// not the guest's own pages: they say «noindex», and a page a robot may not open is one whose «noindex» it
			// never sees (its bare address could still be listed)
			'',
			`Sitemap: ${origin()}/sitemap.xml`,
			'',
		].join('\n'),
	);
});

const escapeXml = (value: string) => escapeHtml(value).replace(/'/g, '&apos;');

/** The public pages, in the order of PAGE_META. */
async function publicPaths(): Promise<string[]> {
	const { enabled } = await getGamesStatus();
	return Object.keys(PAGE_META).filter((pagePath) => PAGE_META[pagePath].index && (pagePath !== '/games' || enabled));
}

seoRouter.get('/sitemap.xml', async (_req, res, next) => {
	try {
		const [paths, menu, lastProduct] = await Promise.all([
			publicPaths(),
			publicMenu(),
			prisma.product.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
		]);
		const photos = [...new Set(menu.products.map((p) => photoUrl(p.image)).filter(Boolean))];
		const urls = paths.map((p) =>
			[
				'\t<url>',
				`\t\t<loc>${escapeXml(origin() + p)}</loc>`,
				// only for the page whose last change is known: a made-up date makes search engines ignore them all
				...(p === '/menu' && lastProduct ? [`\t\t<lastmod>${lastProduct.updatedAt.toISOString()}</lastmod>`] : []),
				...(p === '/menu' ? photos.map((url) => `\t\t<image:image><image:loc>${escapeXml(url)}</image:loc></image:image>`) : []),
				'\t</url>',
			].join('\n'),
		);
		res
			.type('application/xml')
			.send(
				`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urls.join('\n')}\n</urlset>\n`,
			);
	} catch (error) {
		next(error);
	}
});

const DAY_FA = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه'];
/** One line of text: a name or description from the panel cannot start a heading or a list of its own. */
const line = (value: string) => value.replace(/\s+/g, ' ').trim();

seoRouter.get('/llms.txt', async (_req, res, next) => {
	try {
		const [paths, menu, hours] = await Promise.all([publicPaths(), publicMenu(), publicWorkingHours()]);
		const week = [6, 0, 1, 2, 3, 4, 5].map((day) => hours.find((h) => h.dayOfWeek === day)).filter((h) => h !== undefined);
		const text = [
			`# ${BRAND.cafeFa} (${BRAND.nameEn})`,
			'',
			`> ${PAGE_META['/'].description}`,
			'',
			`- آدرس: ${BRAND.contact.addressLines.join('، ')}`,
			`- تلفن: ${BRAND.contact.phone}`,
			`- نقشه: https://www.google.com/maps?q=${BRAND.contact.location.lat},${BRAND.contact.location.lng}`,
			`- نام‌های دیگر: ${BRAND.searchNames.join('، ')}`,
			'',
			'## صفحه‌ها',
			'',
			...paths.map((p) => `- [${PAGE_META[p].label}](${origin()}${p}): ${PAGE_META[p].description}`),
			'',
			'## ساعت کاری',
			'',
			...week.map((h) => `- ${DAY_FA[h.dayOfWeek]}: ${h.isClosed ? 'تعطیل' : `${h.opensAt} تا ${h.closesAt}`}`),
			'',
			'## منو (قیمت‌ها به تومان)',
			...menuSections(menu).flatMap((section) => [
				'',
				`### ${line(section.name)}`,
				'',
				...section.items.map(
					(i) =>
						`- ${line(i.name)}${i.price > 0 ? `: ${i.price.toLocaleString('en-US')} تومان` : ''}${i.isAvailable ? '' : ' (فعلاً ناموجود)'}${i.description ? `. ${line(i.description)}` : ''}`,
				),
			]),
			'',
		].join('\n');
		res.type('text/plain; charset=utf-8').send(text);
	} catch (error) {
		next(error);
	}
});
// the name people often type
seoRouter.get('/llm.txt', (_req, res) => res.redirect(301, '/llms.txt'));

seoRouter.get('/site.webmanifest', (_req, res) => {
	res.type('application/manifest+json').json({
		name: BRAND.cafeFa,
		short_name: BRAND.nameFa,
		description: PAGE_META['/'].description,
		lang: 'fa',
		dir: 'rtl',
		start_url: '/',
		scope: '/',
		display: 'standalone',
		background_color: '#EFEAE4',
		theme_color: '#422E2F',
		icons: [
			{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
			{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
			{ src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
		],
	});
});

// The icons are drawn once from the logo files (so a café with another logo gets its own icons) and kept in memory.
// the built copy first (a server with only dist/), then the sources
const PUBLIC_DIRS = [path.join(PROJECT_ROOT, 'dist', 'client'), path.join(PROJECT_ROOT, 'client', 'public')];
const images = new Map<string, Promise<Buffer>>();
const LOGO_BROWN = '#3A1F12';

async function brandFile(url: string): Promise<Buffer> {
	for (const dir of PUBLIC_DIRS) {
		try {
			return await fs.readFile(path.join(dir, url.replace(/^\//, '')));
		} catch {
			// not in this folder
		}
	}
	throw new Error(`${url} پیدا نشد (client/public).`);
}

/** The square mark (brown with the cream monogram) at `size`; `padding` leaves the safe zone a maskable icon needs. */
async function markPng(size: number, padding = 0): Promise<Buffer> {
	if (!padding) return sharp(await brandFile(BRAND.logo.mark), { density: 384 }).resize(size, size).png().toBuffer();
	const inner = Math.round(size * (1 - 2 * padding));
	const logo = await sharp(await brandFile(BRAND.logo.light), { density: 384 }).resize(inner, inner, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
	return sharp({ create: { width: size, height: size, channels: 4, background: LOGO_BROWN } })
		.composite([{ input: logo, gravity: 'centre' }])
		.png()
		.toBuffer();
}

/** The link preview: the cream logo in the middle of a 1200×630 brown card. */
async function ogPng(): Promise<Buffer> {
	const logo = await sharp(await brandFile(BRAND.logo.light), { density: 384 }).resize(520, 340, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
	return sharp({ create: { width: 1200, height: 630, channels: 4, background: LOGO_BROWN } })
		.composite([{ input: logo, gravity: 'centre' }])
		.png()
		.toBuffer();
}

const IMAGES: Record<string, () => Promise<Buffer>> = {
	'/icons/icon-192.png': () => markPng(192),
	'/icons/icon-512.png': () => markPng(512),
	'/icons/icon-maskable-512.png': () => markPng(512, 0.18),
	'/apple-touch-icon.png': () => markPng(180, 0.12),
	'/favicon.ico': () => markPng(48),
	'/og-image.png': ogPng,
};

for (const [url, draw] of Object.entries(IMAGES)) {
	seoRouter.get(url, async (_req, res, next) => {
		try {
			if (!images.has(url)) images.set(url, draw());
			const png = await images.get(url)!.catch((error: unknown) => {
				images.delete(url);
				throw error;
			});
			res.setHeader('Cache-Control', config.isProd ? 'public, max-age=86400' : 'no-cache');
			res.type('png').send(png);
		} catch (error) {
			next(error);
		}
	});
}
