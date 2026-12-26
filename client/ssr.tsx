import type { ReactNode } from 'react';
import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { setPageData, type PageData } from './shared/page-data';
import { AboutPage } from './site/about/AboutPage';
import { MenuPage } from './site/menu/MenuPage';
import { FeedbackPage } from './site/feedback/FeedbackPage';
import { GamesPage } from './site/games/GamesPage';
import { NotFoundPage } from './site/not-found/NotFoundPage';
import { BookingPage } from './reserve/booking/BookingPage';
import { PaymentPage } from './reserve/payment/PaymentPage';
import { InvoicePage } from './reserve/invoice/InvoicePage';
import { ProfilePage } from './reserve/profile/ProfilePage';
import { TrackPage } from './reserve/track/TrackPage';
import { LoginPage } from './admin/login/LoginPage';

// The pages as HTML, drawn on the server (src/web/frontend.ts). Built by `npm run build` into dist/ssr.
// A visitor sees the page before any script arrives, and a search engine reads its text. The browser then takes the
// same HTML over (shared/mount.tsx). The admin panel itself is not here: it is only for people who signed in.

const PAGES: Record<string, () => ReactNode> = {
	'/': () => <AboutPage />,
	'/menu': () => <MenuPage />,
	'/feedback': () => <FeedbackPage />,
	'/games': () => <GamesPage />,
	'/reserve': () => <BookingPage />,
	'/reserve/payment': () => <PaymentPage />,
	'/reserve/invoice': () => <InvoicePage />,
	'/reserve/profile': () => <ProfilePage />,
	'/reserve/track': () => <TrackPage />,
	'/admin/login': () => <LoginPage />,
	'/404': () => <NotFoundPage />,
};

/** The HTML of a page, or '' for one that is only drawn in the browser. */
export function render(path: string, data: PageData): string {
	const page = PAGES[path];
	if (!page) return '';
	setPageData(data);
	return renderToString(<StrictMode>{page()}</StrictMode>);
}
