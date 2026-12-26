import 'dotenv/config';

const isProd = process.env.NODE_ENV === 'production';
// A public demo (a portfolio or a client preview): production in every other way, but SMS codes are printed
// to the server log (SMS_MODE="console") and payments go to the Zarinpal sandbox. Never set on a real café.
const isDemo = process.env.DEMO_MODE === 'true';

/** SMS providers src/lib/sms.ts can really send with. Empty until one is written: add its SMS_MODE here with it. */
const SMS_PROVIDERS: readonly string[] = [];

if (isProd) {
	const generate = 'یک مقدار تازه بساز: openssl rand -hex 32';
	for (const key of ['JWT_SECRET', 'ADMIN_JWT_SECRET'] as const) {
		const value = process.env[key];
		if (!value) throw new Error(`${key} باید در production تنظیم شود؛ ${generate}`);
		// the samples of .env.example are public (the repository is): with one of them anybody can sign an admin's token
		if (/change-me/i.test(value)) throw new Error(`${key} هنوز مقدار نمونه‌ی .env.example است؛ ${generate}`);
		if (value.length < 32) throw new Error(`${key} در production باید حداقل ۳۲ کاراکتر باشد؛ ${generate}`);
	}
	if (process.env.JWT_SECRET === process.env.ADMIN_JWT_SECRET) {
		throw new Error('JWT_SECRET و ADMIN_JWT_SECRET باید با هم فرق داشته باشند.');
	}
}
if (isProd && !isDemo && !process.env.ZARINPAL_MERCHANT_ID) {
	throw new Error('ZARINPAL_MERCHANT_ID باید در production تنظیم شود.');
}
if (isProd && !isDemo && process.env.PAYMENT_MODE !== 'live') {
	throw new Error('در production باید PAYMENT_MODE="live" تنظیم شود؛ وگرنه پرداخت‌ها به درگاه آزمایشی می‌روند و پولی دریافت نمی‌شود.');
}
if (isProd && !isDemo && !SMS_PROVIDERS.includes(process.env.SMS_MODE ?? '')) {
	// also when SMS_MODE is missing: before, the server started quietly and every login code only went to the log
	throw new Error(
		'هنوز سرویس پیامک واقعی به پروژه وصل نشده (src/lib/sms.ts)؛ مشتری کد ورود و رزرو را نمی‌گیرد. برای نسخه‌ی نمایشی DEMO_MODE="true" و SMS_MODE="console" بگذار.',
	);
}
if (isProd && !process.env.DATABASE_URL) {
	throw new Error('DATABASE_URL باید در production تنظیم شود.');
}
if (isProd && !process.env.APP_URL) {
	throw new Error(
		'APP_URL باید در production تنظیم شود؛ وگرنه آدرس بازگشت از درگاه پرداخت به localhost اشاره می‌کند و پرداخت‌ها هرگز تایید نمی‌شوند.',
	);
}
if (isProd && process.env.APP_URL) {
	const url = URL.canParse(process.env.APP_URL) ? new URL(process.env.APP_URL) : null;
	const local = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
	// the cookies are «secure» in production: on plain http nobody could stay signed in
	if (!url || (url.protocol !== 'https:' && !local)) throw new Error('APP_URL در production باید آدرس کامل https باشد، مثل https://example.ir');
}
if (isProd && isDemo) {
	console.warn('⚠️  DEMO_MODE=true: پیامک‌ها فقط در لاگ چاپ می‌شوند و پرداخت به درگاه آزمایشی می‌رود. برای کافه‌ی واقعی این خط را حذف کن.');
}
// حتی خارج از production هم اگه از کلید پیش‌فرض استفاده می‌شه، باید واضح دیده بشه
if (!process.env.JWT_SECRET || !process.env.ADMIN_JWT_SECRET) {
	console.warn('⚠️  هشدار: کلیدهای JWT پیش‌فرض در حال استفاده‌اند. این حالت فقط برای توسعه‌ی محلی امنه.');
}
for (const key of ['JWT_SECRET', 'ADMIN_JWT_SECRET'] as const) {
	const value = process.env[key];
	if (!isProd && value && value.length < 32) {
		console.warn(`⚠️  هشدار: ${key} کوتاه‌تر از ۳۲ کاراکتره و به‌راحتی قابل حدس زدنه.`);
	}
}

export const config = {
	port: Number.isInteger(Number(process.env.PORT)) && Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 3000,
	nodeEnv: process.env.NODE_ENV || 'development',
	appUrl: process.env.APP_URL || 'http://localhost:3000',
	jwtSecret: process.env.JWT_SECRET || 'dev-user-secret-change-me',
	adminJwtSecret: process.env.ADMIN_JWT_SECRET || 'dev-admin-secret-change-me',
	smsMode: process.env.SMS_MODE || 'console',
	paymentMode: (process.env.PAYMENT_MODE === 'live' ? 'live' : 'sandbox') as 'live' | 'sandbox',
	zarinpalMerchantId: process.env.ZARINPAL_MERCHANT_ID || '',
	isProd,
	isDemo,
	isTest: process.env.NODE_ENV === 'test',
	/**
	 * How many proxies stand in front of the app (nginx = 1, Cloudflare + nginx = 2). req.ip, and with it every
	 * rate limit, depends on it: one too few and all visitors share the proxy's IP (one visitor's limit blocks
	 * everyone); one too many and a visitor can fake their IP. Only used in production.
	 */
	trustProxyHops: (() => {
		const hops = Number(process.env.TRUST_PROXY ?? 1);
		return Number.isInteger(hops) && hops >= 0 ? hops : 1;
	})(),
} as const;
