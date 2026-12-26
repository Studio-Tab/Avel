import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import type { Server } from 'http';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { ViteDevServer } from 'vite';
import { config } from '../config.js';
import { PROJECT_ROOT } from '../lib/paths.js';
import { fillBrandTokens } from '../brand.js';
import { LEGACY_REDIRECTS, NOT_FOUND_PAGE, findPage, type PageEntry } from './pages.js';
import { jsonForScript, withSeo } from './seo.js';
import { pageData, type ServerPageData } from './page-data.js';

// The React pages, served by this same Express server:
//   development → Vite in middleware mode (instant reload, sources from client/)
//   production  → the output of `vite build` in dist/client

export const CLIENT_SOURCE_DIR = path.join(PROJECT_ROOT, 'client');
export const CLIENT_BUILD_DIR = path.join(PROJECT_ROOT, 'dist', 'client');

/** Built by `vite build --ssr` from client/ssr.tsx: the pages as HTML, drawn on the server. */
const RENDERER_FILE = path.join(PROJECT_ROOT, 'dist', 'ssr', 'ssr.js');

let vite: ViteDevServer | null = null;
const htmlCache = new Map<string, string>();

/** Vite's middleware is mounted here once the dev server starts (see startViteDevServer). */
export const viteDevRouter = express.Router();

async function pageHtml(page: PageEntry): Promise<string> {
	if (vite) {
		const source = await fs.readFile(path.join(CLIENT_SOURCE_DIR, page.html), 'utf8');
		return vite.transformIndexHtml(`/${page.html}`, source);
	}
	const cached = htmlCache.get(page.html);
	if (cached) return cached;
	const built = path.join(CLIENT_BUILD_DIR, page.html);
	// Without a build (e.g. while running the API tests) the untransformed source page is enough
	// to answer the request; real visitors always get the built page.
	// (the build already has the café's name in it; the source pages still have the %BRAND_…% placeholders)
	const html = fillBrandTokens(await fs.readFile(existsSync(built) ? built : path.join(CLIENT_SOURCE_DIR, page.html), 'utf8'));
	htmlCache.set(page.html, html);
	return html;
}

type Renderer = { render: (pagePath: string, data: ServerPageData) => string };
let renderer: Promise<Renderer | null> | null = null;

function loadRenderer(): Promise<Renderer | null> {
	// development: read again on every request, so an edited page is drawn as it is now
	if (vite) return vite.ssrLoadModule('/ssr.tsx') as Promise<unknown> as Promise<Renderer>;
	// without a build (the API tests) the pages are only drawn in the browser
	renderer ??= existsSync(RENDERER_FILE) ? (import(pathToFileURL(RENDERER_FILE).href) as Promise<Renderer>) : Promise.resolve(null);
	return renderer;
}

/**
 * A page complete in its HTML: drawn with its data, which travels along so the browser continues from the same point
 * (client/shared/page-data.ts). If anything here fails, the visitor still gets the page: the browser draws it.
 */
function drawnPage(page: PageEntry): Promise<string> {
	// visitors who ask at the same moment get the same drawing: a rush (or a flood) of one page costs one page
	let work = pagesInWork.get(page.path);
	if (!work) {
		work = drawPage(page).finally(() => pagesInWork.delete(page.path));
		pagesInWork.set(page.path, work);
	}
	return work;
}

const pagesInWork = new Map<string, Promise<string>>();

async function drawPage(page: PageEntry): Promise<string> {
	const shell = await pageHtml(page);
	let data: ServerPageData = { path: page.path };
	let content = '';
	try {
		const { render } = (await loadRenderer()) ?? {};
		if (render) {
			data = await pageData(page.path);
			content = render(page.path, data);
		}
	} catch (error) {
		console.error(`صفحه‌ی ${page.path} روی سرور ساخته نشد؛ مرورگر آن را می‌سازد:`, error);
		data = { path: page.path };
	}
	const html = await withSeo(shell, page.path, data.menu);
	if (!content) return html;
	const state = `<script type="application/json" id="page-data">${jsonForScript(data)}</script>`;
	return html.replace(/(<div id="root"[^>]*>)\s*(<\/div>)/, (_all, open: string, close: string) => `${open}${content}${close}\n\t\t${state}`);
}

/** Old addresses (…/payment.html, /src/pages/menu/menu.html, …) → the new clean URLs, query kept. */
export function legacyRedirects(req: Request, res: Response, next: NextFunction): void {
	if ((req.method !== 'GET' && req.method !== 'HEAD') || !Object.hasOwn(LEGACY_REDIRECTS, req.path)) return next();
	const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
	res.redirect(301, LEGACY_REDIRECTS[req.path] + query);
}

export async function servePage(req: Request, res: Response, next: NextFunction): Promise<void> {
	if (req.method !== 'GET' && req.method !== 'HEAD') return next();
	const page = findPage(req.path);
	if (!page) return next();
	// nobody signed in: straight to the login page (before: the whole panel was downloaded to find that out)
	if (page.path === '/admin' && !req.cookies?.adminToken) return res.redirect(302, '/admin/login');
	try {
		const html = await drawnPage(page);
		// HTML is never cached, so a deploy is visible immediately; the hashed assets it points to are
		res.setHeader('Cache-Control', 'no-cache');
		res.type('html').send(html);
	} catch (error) {
		next(error);
	}
}

/** An address that is not a page: the 404 page, with status 404 (search engines drop the address). */
export async function serveNotFound(_req: Request, res: Response, next: NextFunction): Promise<void> {
	try {
		const html = await drawnPage(NOT_FOUND_PAGE);
		res.setHeader('Cache-Control', 'no-cache');
		res.status(404).type('html').send(html);
	} catch (error) {
		next(error);
	}
}

const serveBuilt = express.static(CLIENT_BUILD_DIR, {
	index: false,
	maxAge: config.isProd ? '7d' : 0,
	setHeaders: (res, filePath) => {
		if (config.isProd && filePath.includes(`${path.sep}assets${path.sep}`)) {
			res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
		}
	},
});

/**
 * Built JS/CSS (content-hashed, cached for a year) and the public files (fonts, images);
 * in development Vite serves all of these from client/ instead.
 */
export function clientFiles(req: Request, res: Response, next: NextFunction): void {
	if (vite) return viteDevRouter(req, res, next);
	serveBuilt(req, res, next);
}

/** Development only: serve the React sources through Vite, with hot reload over the same HTTP server. */
export async function startViteDevServer(httpServer: Server): Promise<void> {
	const { createServer } = await import('vite');
	vite = await createServer({
		configFile: path.join(PROJECT_ROOT, 'vite.config.ts'),
		server: { middlewareMode: true, hmr: { server: httpServer } },
		appType: 'custom',
	});
	viteDevRouter.use(vite.middlewares);
}

export async function stopViteDevServer(): Promise<void> {
	await vite?.close();
	vite = null;
}
