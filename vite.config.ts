import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fillBrandTokens } from './src/brand.js';
import { NOT_FOUND_PAGE, PAGES } from './src/web/pages.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/** The café's name and tab icon in every page's index.html (%BRAND_FA% …), from src/brand.ts. */
const brandPages: Plugin = {
	name: 'brand-pages',
	transformIndexHtml: (html) => fillBrandTokens(html),
};
const CLIENT = path.join(ROOT, 'client');

// One build entry per page (see src/web/pages.ts). Shared code (React, API helpers) is split into
// common chunks automatically; each page still loads only its own stylesheet.
export default defineConfig(({ isSsrBuild }) => ({
	root: CLIENT,
	// client/public → served at the site root: /fonts/…, /images/…, /maps/…
	publicDir: path.join(CLIENT, 'public'),
	plugins: [react(), brandPages],
	build: {
		// `vite build --ssr ssr.tsx`: the same pages for the server (client/ssr.tsx), without the public files
		outDir: path.join(ROOT, 'dist', isSsrBuild ? 'ssr' : 'client'),
		emptyOutDir: true,
		copyPublicDir: !isSsrBuild,
		rollupOptions: isSsrBuild
			? {}
			: {
					input: Object.fromEntries([...PAGES, NOT_FOUND_PAGE].map((page) => [page.html.replace(/\/index\.html$/, '').replace(/\//g, '-'), path.join(CLIENT, page.html)])),
				},
	},
}));
