// What the server already knows when it sends a page (src/web/page-data.ts): the menu, the working hours, … The page is
// drawn with it on the server, so its HTML is complete, and the same data travels along in the HTML, so the browser
// draws exactly the same thing at once and asks nothing again. Everything here is optional: without it (an error on
// the server, an old cached page) each page loads its data itself, as it always did.

import type { PublicReview } from '../site/feedback/api';
import type { Category, MenuType, Product } from '../site/menu/api';
import type { WorkingDay } from '../site/about/hours';
import type { PublicConfig } from '../reserve/common/types';
import type { GameKey } from '../site/games/data';

export interface PageData {
	/** The page's address («/menu»). */
	path?: string;
	/** Whether the café's games page is open. */
	games?: boolean;
	menu?: { menuTypes: MenuType[]; categories: Category[]; products: Product[] };
	hours?: WorkingDay[];
	reviews?: PublicReview[];
	/** The booking page: the café's days and rules. */
	config?: PublicConfig;
	/** The games page: the games to list (their cards are loaded after the page). */
	gameList?: GameKey[];
}

let current: PageData | null = null;

/** On the server, right before a page is drawn (drawing is synchronous, so two visitors never mix). */
export function setPageData(data: PageData): void {
	current = data;
}

export function pageData(): PageData {
	if (current) return current;
	try {
		current = JSON.parse(document.getElementById('page-data')?.textContent || '{}') as PageData;
	} catch {
		current = {};
	}
	return current;
}

/** The page's address, in the browser and on the server alike. */
export const pagePath = (): string => pageData().path ?? (window.location.pathname.replace(/\/+$/, '') || '/');

/** The address's «?…» part; empty while drawing on the server (a page reads it after it loaded). */
export const pageSearch = (): string => (typeof window === 'undefined' ? '' : window.location.search);
