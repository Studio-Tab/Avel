import { getPublicConfig } from '../services/availability.service.js';
import { getGamesData, getGamesStatus } from '../services/games.service.js';
import { publicMenu, publicReviews, publicWorkingHours, type PublicMenu } from '../services/site-data.service.js';

// What a page is drawn with on the server and what travels along to the browser. The same shape as PageData in
// client/shared/page-data.ts. Only what every visitor may see: nothing here depends on who is asking.

export interface ServerPageData {
	path: string;
	games?: boolean;
	menu?: PublicMenu;
	hours?: Awaited<ReturnType<typeof publicWorkingHours>>;
	reviews?: Awaited<ReturnType<typeof publicReviews>>;
	config?: Awaited<ReturnType<typeof getPublicConfig>>;
	gameList?: string[];
}

/** Newest reviews on the feedback page (the number the page asks the API for itself). */
const REVIEWS_SHOWN = 30;

const PAGE_CONTENT: Record<string, () => Promise<Partial<ServerPageData>>> = {
	'/': async () => ({ hours: await publicWorkingHours() }),
	'/menu': async () => ({ menu: await publicMenu() }),
	'/feedback': async () => ({ reviews: await publicReviews({ skip: 0, take: REVIEWS_SHOWN }) }),
	'/reserve': async () => ({ config: await getPublicConfig() }),
	'/games': async () => {
		const data = await getGamesData();
		// only the list: the cards (hundreds of KB) are loaded by the page itself afterwards
		return data.enabled ? { gameList: data.games } : {};
	},
};

export async function pageData(pagePath: string): Promise<ServerPageData> {
	const [status, content] = await Promise.all([getGamesStatus(), PAGE_CONTENT[pagePath]?.()]);
	return { path: pagePath, games: status.enabled, ...content };
}
