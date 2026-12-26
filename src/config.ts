import 'dotenv/config';
import { randomBytes } from 'node:crypto';

const isProd = process.env.NODE_ENV === 'production';
// A public demo (a portfolio or a client preview): production in every other way, but SMS codes are printed
// to the server log (SMS_MODE="console") and payments go to the Zarinpal sandbox. Never set on a real café.
const isDemo = process.env.DEMO_MODE?.trim() === 'true';

/** SMS providers src/lib/sms.ts can really send with. Empty until one is written: add its SMS_MODE here with it. */
const SMS_PROVIDERS: readonly string[] = [];

const env = (key: string) => process.env[key]?.trim() ?? '';
const SECRETS = ['JWT_SECRET', 'ADMIN_JWT_SECRET'] as const;
// the samples of .env.example are public (the repository is): with one of them anybody can sign an admin's token
const isSample = (value: string) => /change-me/i.test(value);

/** This computer or the local network: an address nobody on the internet can open. */
function isLocalHost(hostname: string): boolean {
	return (
		!hostname.includes('.') || // localhost, [::1], a computer's name
		/\.(localhost|local)$/.test(hostname) ||
		/^(127|10)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
	);
}

const appUrl = URL.canParse(env('APP_URL')) ? new URL(env('APP_URL')) : null;
const webUrl = appUrl && /^https?:$/.test(appUrl.protocol) ? appUrl : null;

/** Everything that makes these settings unsafe to run with, all at once. Never contains a value, only the names. */
function unsafeSettings(): string[] {
	const problems: string[] = [];
	const nodeEnv = process.env.NODE_ENV ?? '';
	if (!['', 'development', 'test', 'production'].includes(nodeEnv)) {
		// «Production» or «prod» used to count as development: known keys, no secure cookies, login codes in the log
		problems.push('NODE_ENV فقط می‌تواند development یا production باشد (با حروف کوچک).');
	}
	if (!isProd) {
		if (webUrl && !isLocalHost(webUrl.hostname)) {
			problems.push('APP_URL یک آدرس اینترنتی است ولی NODE_ENV="production" نیست؛ سایتی که روی اینترنت است باید production باشد.');
		}
		if (!nodeEnv && import.meta.url.endsWith('.js')) {
			// the built version (npm start) is what runs on a server; `npm run dev` runs the .ts sources
			problems.push('NODE_ENV تنظیم نشده؛ روی سرور "production" و روی کامپیوتر خودت "development" بگذار.');
		}
		return problems;
	}

	const generate = 'یک مقدار تازه بساز: openssl rand -hex 32';
	for (const key of SECRETS) {
		const value = env(key);
		if (!value) problems.push(`${key} تنظیم نشده؛ ${generate}`);
		else if (isSample(value)) problems.push(`${key} هنوز مقدار نمونه‌ی .env.example است؛ ${generate}`);
		else if (value.length < 32) problems.push(`${key} باید حداقل ۳۲ کاراکتر باشد؛ ${generate}`);
		else if (new Set(value).size < 10) problems.push(`${key} قابل حدس زدن است (چند کاراکتر تکراری)؛ ${generate}`);
	}
	if (env('JWT_SECRET') && env('JWT_SECRET') === env('ADMIN_JWT_SECRET')) {
		problems.push('JWT_SECRET و ADMIN_JWT_SECRET باید با هم فرق داشته باشند.');
	}

	if (!env('DATABASE_URL')) problems.push('DATABASE_URL تنظیم نشده.');
	else if (env('DATABASE_URL').includes('YOUR_PASSWORD')) problems.push('DATABASE_URL هنوز مقدار نمونه‌ی .env.example است.');

	if (!webUrl) {
		problems.push('APP_URL باید آدرس کامل سایت باشد، مثل https://example.ir؛ درگاه پرداخت مشتری را به همین آدرس برمی‌گرداند.');
	} else {
		// a demo may be tried on this computer; a real café there would send its payments back to nowhere
		const localDemo = isDemo && isLocalHost(webUrl.hostname);
		// the cookies are «secure» in production: on plain http nobody could stay signed in
		if (webUrl.protocol !== 'https:' && !localDemo) problems.push('APP_URL باید با https شروع شود.');
		if (isLocalHost(webUrl.hostname) && !localDemo) problems.push('APP_URL آدرس همین کامپیوتر است، نه آدرس سایت.');
		if (webUrl.pathname !== '/' || webUrl.search || webUrl.hash || webUrl.username || webUrl.password) {
			problems.push('APP_URL فقط آدرس دامنه است؛ چیزی بعد از آن ننویس.');
		}
	}
	if (process.env.TRUST_PROXY !== undefined && !/^\d$/.test(env('TRUST_PROXY'))) {
		problems.push('TRUST_PROXY باید یک عدد باشد: ۱ برای nginx، ۲ برای Cloudflare و nginx (با رقم انگلیسی).');
	}

	if (isDemo) {
		// a demo prints its login codes to the log and has made-up data: no real money there
		if (env('PAYMENT_MODE') === 'live') problems.push('DEMO_MODE="true" و PAYMENT_MODE="live" با هم نمی‌شوند؛ نسخه‌ی نمایشی نباید پول واقعی بگیرد.');
		return problems;
	}
	if (env('PAYMENT_MODE') !== 'live') {
		problems.push('PAYMENT_MODE باید "live" باشد؛ وگرنه پرداخت‌ها به درگاه آزمایشی می‌روند و پولی دریافت نمی‌شود.');
	}
	if (!/^[0-9a-f-]{36}$/i.test(env('ZARINPAL_MERCHANT_ID'))) problems.push('ZARINPAL_MERCHANT_ID باید کد ۳۶ کاراکتری پذیرنده در زرین‌پال باشد.');
	if (!SMS_PROVIDERS.includes(env('SMS_MODE'))) {
		// also when SMS_MODE is missing: before, the server started quietly and every login code only went to the log
		problems.push(
			'هنوز سرویس پیامک واقعی به پروژه وصل نشده (src/lib/sms.ts)؛ مشتری کد ورود و رزرو را نمی‌گیرد. برای نسخه‌ی نمایشی DEMO_MODE="true" و SMS_MODE="console" بگذار.',
		);
	}
	return problems;
}

const problems = unsafeSettings();
if (problems.length) throw new Error(`سرور با این تنظیمات بالا نمی‌آید؛ فایل .env را درست کن:\n${problems.map((line) => `  • ${line}`).join('\n')}\n`);

if (isProd && isDemo) {
	console.warn('⚠️  DEMO_MODE=true: پیامک‌ها فقط در لاگ چاپ می‌شوند و پرداخت به درگاه آزمایشی می‌رود. برای کافه‌ی واقعی این خط را حذف کن.');
}

/**
 * The key a kind of token is signed with. Without one (development only) it is made up for this run: a fixed default
 * would be public with the code, and anybody on the same Wi-Fi could sign themselves an admin's token.
 */
function secret(key: (typeof SECRETS)[number]): string {
	const value = env(key);
	if (!value) console.warn(`⚠️  ${key} تنظیم نشده؛ یک کلید موقت ساخته شد و با هر بار اجرای سرور باید دوباره وارد شوی.`);
	else if (!isProd && isSample(value)) console.warn(`⚠️  ${key} مقدار نمونه است؛ فقط روی کامپیوتر خودت قابل استفاده است.`);
	return value || randomBytes(32).toString('hex');
}

export const config = {
	port: Number.isInteger(Number(process.env.PORT)) && Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 3000,
	/**
	 * Where the server listens. Behind a proxy (TRUST_PROXY) only this computer may reach it: whoever opened the port
	 * directly could write any address into X-Forwarded-For, and no rate limit would stop them. In development, or
	 * without a proxy, the whole network (a phone on the same Wi-Fi). In a container: HOST="0.0.0.0", port not published.
	 */
	host: env('HOST') || (isProd && env('TRUST_PROXY') !== '0' ? '127.0.0.1' : undefined),
	nodeEnv: process.env.NODE_ENV || 'development',
	/** Without a slash at the end: addresses are made by adding a path to it. */
	appUrl: webUrl?.origin ?? (env('APP_URL') || 'http://localhost:3000'),
	jwtSecret: secret('JWT_SECRET'),
	adminJwtSecret: secret('ADMIN_JWT_SECRET'),
	smsMode: env('SMS_MODE') || 'console',
	paymentMode: (env('PAYMENT_MODE') === 'live' ? 'live' : 'sandbox') as 'live' | 'sandbox',
	zarinpalMerchantId: env('ZARINPAL_MERCHANT_ID'),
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
