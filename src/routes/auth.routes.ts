import express, { type Request } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma.js';
import { clearCookie, endToken, knownDevice, setCookie, signAdminToken, signDeviceToken, signGuestToken, signUserToken } from '../lib/auth.js';
import { latinDigits, normalizePhone } from '../lib/time.js';
import { otpMessage, sendMockSms } from '../lib/sms.js';
import { clientKey, limit } from '../lib/rate-limit.js';
import { randomInt } from 'crypto';
import { optionalUser, requireUser } from '../middleware/auth.js';
import { normalizeUsername } from '../lib/roles.js';
import { currentUser } from '../lib/request.js';
import { lock } from '../lib/transaction.js';
import { toCustomerUser } from '../services/reservation.service.js';

// هش bcrypt معتبر (۶۰ کاراکتر) از یک رشته‌ی تصادفی؛ فقط برای یکسان نگه داشتن زمان پاسخ
const DUMMY_PASSWORD_HASH = '$2b$10$aSeBTOggmRzaYYKHqHDz2eQPrC5Eacr6fNxBub.SHZAKJ3gq1ahba';

export const authRouter = express.Router();

const OTP_PURPOSES = ['LOGIN', 'GUEST_ACCESS'];
/** Wrong guesses allowed on one code. */
const OTP_MAX_ATTEMPTS = 5;

function makeOtpCode() {
	return String(randomInt(100000, 1000000));
}

// ارسال کد: هر IP حداکثر ۱۰ پیامک در ۱۰ دقیقه، و هر شماره حداکثر یکی در دقیقه (OTP_COOLDOWN_MS، پایین‌تر).
// قبلاً سقف ۵ ارسال روی خود شماره بود: هر کسی می‌توانست با ۵ درخواست ورود یک شماره‌ی دیگر را ۱۰ دقیقه ببندد.
// حالا مهاجم حداکثر یک دقیقه معطلش می‌کند، و بمباران پیامکی هم به یکی در دقیقه محدود است.
const otpKey = (req: Request): string => `${clientKey(req)}:${normalizePhone(req.body?.phone)}`;
const OTP_COOLDOWN_MS = 60 * 1000;
const otpSendLimiter = limit({
	windowMs: 10 * 60 * 1000,
	max: 10,
	message: {
		message: 'تعداد درخواست بیش از حد مجاز است؛ کمی بعد دوباره تلاش کن.',
	},
});
const otpVerifyLimiter = limit({
	windowMs: 10 * 60 * 1000,
	max: 10,
	keyGenerator: otpKey,
	message: {
		message: 'تعداد تلاش بیش از حد مجاز است؛ کمی بعد دوباره تلاش کن.',
	},
});
const adminLoginLimiter = limit({
	windowMs: 15 * 60 * 1000,
	max: 8,
	// only wrong attempts count. Before, every login did: the café's staff share one internet address, so a few
	// logins and logouts (a shift change, showing the panel with each role) locked everyone out for 15 minutes.
	skipSuccessfulRequests: true,
	message: {
		message: 'تعداد تلاش بیش از حد مجاز است؛ کمی بعد دوباره تلاش کن.',
	},
});
// هر نام کاربری هم سقف خودش را دارد، تا حدس زدن رمز یک ادمین با عوض کردن IP ممکن نباشد.
// A browser that has signed in to this account before is counted on its own: otherwise anybody who knows the username
// could keep the owner locked out for ever with ten wrong passwords every 15 minutes.
function adminLoginKey(req: Request): string {
	const username = normalizeUsername(req.body?.username).slice(0, 64);
	const device = knownDevice(req.cookies?.adminDevice, username);
	return device ? `admin:${username}:${device}` : `admin:${username}`;
}
const adminUserLimiter = limit({
	windowMs: 15 * 60 * 1000,
	max: 10,
	keyGenerator: adminLoginKey,
	// only wrong passwords count: the admin's own logins never lock the account
	skipSuccessfulRequests: true,
	message: {
		message: 'برای این حساب تلاش‌های ناموفق زیادی ثبت شده؛ ۱۵ دقیقه‌ی دیگر دوباره تلاش کن.',
	},
});

authRouter.post('/otp/send', otpSendLimiter, async (req, res, next) => {
	try {
		const phone = normalizePhone(req.body?.phone);
		const purpose = req.body?.purpose || 'LOGIN';
		if (!phone) return res.status(400).json({ message: 'شماره موبایل نامعتبر است.' });
		// قبلاً مقدار نامعتبر مستقیم به دیتابیس می‌رفت و خطای خام Prisma با کد ۵۰۰ برمی‌گشت
		if (!OTP_PURPOSES.includes(purpose)) return res.status(400).json({ message: 'نوع درخواست نامعتبر است.' });
		const code = makeOtpCode();
		const codeHash = await bcrypt.hash(code, 10);
		// One code a minute, also for requests that arrive together: they wait for each other here. Before, all of them
		// read «no code yet» and every one sent its own SMS.
		const { createdOtp, wait } = await prisma.$transaction(async (tx) => {
			await lock(tx, `otp:${purpose}:${phone}`);
			const last = await tx.otpCode.findFirst({ where: { phone, purpose }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
			const left = last ? OTP_COOLDOWN_MS - (Date.now() - last.createdAt.getTime()) : 0;
			if (left > 0) return { createdOtp: null, wait: left };
			const expiresAt = new Date(Date.now() + 2 * 60 * 1000);
			return { createdOtp: await tx.otpCode.create({ data: { phone, purpose, codeHash, expiresAt } }), wait: 0 };
		});
		if (!createdOtp) {
			const seconds = Math.ceil(wait / 1000);
			res.setHeader('Retry-After', String(seconds));
			return res.status(429).json({ message: `برای ارسال دوباره‌ی کد ${seconds.toLocaleString('fa-IR')} ثانیه صبر کن.` });
		}
		// پاک‌سازی کدهای منقضی/مصرف‌شده‌ی همین شماره تا جدول بی‌نهایت بزرگ نشود
		prisma.otpCode
			.deleteMany({
				where: {
					phone,
					OR: [{ expiresAt: { lt: new Date() } }, { consumedAt: { not: null } }],
				},
			})
			.catch((error) => console.error('پاک‌سازی کدهای قدیمی ناموفق بود:', error));
		try {
			await sendMockSms({ phone, type: 'OTP', message: otpMessage(code) });
		} catch (smsError) {
			// کد ساخته شده ولی ارسال نشده؛ پاکش می‌کنیم تا تلاش بعدی کاربر تمیز باشد
			console.error('ارسال کد تایید ناموفق بود:', smsError);
			// فقط همین کدی که الان ساخته شد پاک می‌شه، نه کدهای معتبر قبلی
			await prisma.otpCode.delete({ where: { id: createdOtp.id } }).catch(() => {});
			return res.status(503).json({ message: 'ارسال پیامک در حال حاضر ممکن نیست؛ کمی بعد دوباره تلاش کن.' });
		}
		res.json({
			message: 'کد تایید ارسال شد.',
		});
	} catch (error) {
		next(error);
	}
});

authRouter.post('/otp/verify', otpVerifyLimiter, async (req, res, next) => {
	try {
		const phone = normalizePhone(req.body?.phone);
		const { code, name, purpose = 'LOGIN', trackingCode } = req.body || {};
		if (!phone) return res.status(400).json({ message: 'شماره موبایل نامعتبر است.' });
		if (!OTP_PURPOSES.includes(purpose)) return res.status(400).json({ message: 'نوع درخواست نامعتبر است.' });

		const otp = await prisma.otpCode.findFirst({
			where: {
				phone,
				purpose,
				consumedAt: null,
				expiresAt: { gt: new Date() },
			},
			orderBy: { createdAt: 'desc' },
		});
		if (!otp) return res.status(400).json({ message: 'کد تایید اشتباه یا منقضی است.' });
		// هر تلاش اول شمرده می‌شود، با شرط در خود update: قبلاً «کمتر از ۵ بار» جدا خوانده می‌شد و درخواست‌های
		// هم‌زمان (از IPهای مختلف) همه از همان شمارنده‌ی قدیمی رد می‌شدند و بیش از ۵ حدس روی یک کد ممکن بود
		const counted = await prisma.otpCode.updateMany({
			where: { id: otp.id, consumedAt: null, attempts: { lt: OTP_MAX_ATTEMPTS } },
			data: { attempts: { increment: 1 } },
		});
		if (counted.count === 0) return res.status(400).json({ message: 'کد تایید اشتباه یا منقضی است.' });

		const match = await bcrypt.compare(latinDigits(String(code || '')).trim(), otp.codeHash);
		if (!match) return res.status(400).json({ message: 'کد تایید اشتباه یا منقضی است.' });
		// A code works once, also when two correct answers arrive at the same moment. It is only spent when everything
		// else is right: a mistyped tracking code or a forgotten name used to cost a new SMS and a minute of waiting.
		// (Each try still counts as one of the five.)
		const spendCode = async () => (await prisma.otpCode.updateMany({ where: { id: otp.id, consumedAt: null }, data: { consumedAt: new Date() } })).count === 1;
		const spent = () => res.status(400).json({ message: 'کد تایید اشتباه یا منقضی است.' });

		if (purpose === 'GUEST_ACCESS') {
			const cleanTrackingCode = latinDigits(String(trackingCode || ''))
				.trim()
				.toUpperCase();
			const reservation = await prisma.reservation.findFirst({
				where: { trackingCode: cleanTrackingCode, customerPhone: phone },
			});
			if (!reservation)
				return res.status(404).json({
					message: 'رزرو با این شماره و کد پیگیری پیدا نشد.',
				});
			if (!(await spendCode())) return spent();
			const token = signGuestToken({
				phone,
				reservationId: reservation.id,
				trackingCode: cleanTrackingCode,
			});
			setCookie(res, 'guestToken', token);
			return res.json({
				message: 'دسترسی مهمان تایید شد.',
				reservationId: reservation.id,
			});
		}

		const safeName = name ? String(name).trim().slice(0, 80) : null;
		const existing = await prisma.user.findUnique({ where: { phone } });
		// before, a deactivated account got its cookie and could still change its name here
		if (existing && !existing.isActive) return res.status(403).json({ message: 'حساب کاربری غیرفعال شده است.' });
		// A new account without a typed name takes the name of this number's last booking (e.g. a phone booking).
		// An existing account keeps its own name unless one is typed: before, signing in without a name replaced it
		// with the customer name of the last reservation (often booked for someone else).
		let newName = safeName;
		if (!existing && !newName) {
			const previous = await prisma.reservation.findFirst({
				where: { customerPhone: phone, customerName: { not: '' } },
				orderBy: { createdAt: 'desc' },
				select: { customerName: true },
			});
			newName = previous?.customerName?.trim() || null;
			if (!newName) return res.status(400).json({ message: 'برای ساخت حساب، وارد کردن نام لازم است.' });
		}
		if (!(await spendCode())) return spent();

		const user = await prisma.user.upsert({
			where: { phone },
			update: safeName ? { name: safeName } : {},
			create: { phone, name: newName },
		});

		await prisma.reservation
			.updateMany({ where: { customerPhone: phone, userId: null }, data: { userId: user.id } })
			.catch((error) => console.error('اتصال رزروهای قبلی به حساب ناموفق بود:', error));

		setCookie(res, 'userToken', signUserToken(user));
		res.json({ message: 'ورود انجام شد.', user: toCustomerUser(user) });
	} catch (error) {
		next(error);
	}
});

authRouter.get('/me', optionalUser, (req, res) => {
	res.json({ user: req.user ? toCustomerUser(req.user) : null });
});

authRouter.patch('/me', requireUser, async (req, res, next) => {
	try {
		const safeName = req.body?.name ? String(req.body.name).trim().slice(0, 80) : '';
		// نام برای پیگیری رزرو ضروریه؛ نباید بشه خالیش کرد
		if (!safeName) return res.status(400).json({ message: 'نام نمی‌تواند خالی باشد.' });
		const user = await prisma.user.update({
			where: { id: currentUser(req).id },
			data: { name: safeName },
		});
		res.json({ user: toCustomerUser(user) });
	} catch (error) {
		next(error);
	}
});

authRouter.post('/logout', optionalUser, async (req, res) => {
	// بالا بردن tokenVersion باعث می‌شود توکن‌های صادرشده‌ی قبلی دیگر پذیرفته نشوند
	if (req.user) {
		await prisma.user
			.update({ where: { id: req.user.id }, data: { tokenVersion: { increment: 1 } } })
			.catch((error) => console.error('باطل‌کردن توکن هنگام خروج ناموفق بود:', error));
	}
	endToken(req.cookies?.guestToken, 'guest');
	clearCookie(res, 'userToken');
	clearCookie(res, 'guestToken');
	res.json({ message: 'خروج انجام شد.' });
});

authRouter.post('/admin/login', adminLoginLimiter, adminUserLimiter, async (req, res, next) => {
	try {
		// باید با normalizeUsername موقع ساخت ادمین هماهنگ باشه، وگرنه ورود شکست می‌خوره
		const username = normalizeUsername(req.body?.username);
		const password = typeof req.body?.password === 'string' ? req.body.password : '';
		if (!username || !password) return res.status(400).json({ message: 'نام کاربری و رمز عبور لازم است.' });
		if (username.length > 64 || password.length > 128) return res.status(400).json({ message: 'اطلاعات ورود اشتباه است.' });

		const admin = await prisma.adminUser.findUnique({ where: { username } });
		// حتی وقتی ادمین وجود ندارد یک مقایسه‌ی ساختگی انجام می‌شود تا زمان پاسخ
		// در هر دو حالت یکسان بماند و نام‌های کاربری معتبر از روی زمان لو نروند.
		// هش باید یک هش معتبر ۶۰ کاراکتری bcrypt باشد، وگرنه compare فوراً false برمی‌گرداند.
		const hashToCompare = admin?.passwordHash || DUMMY_PASSWORD_HASH;
		const ok = await bcrypt.compare(password, hashToCompare);
		if (!admin || !admin.isActive || !ok) return res.status(401).json({ message: 'اطلاعات ورود اشتباه است.' });
		setCookie(res, 'adminToken', signAdminToken(admin));
		if (!knownDevice(req.cookies?.adminDevice, username)) setCookie(res, 'adminDevice', signDeviceToken(username));
		res.json({
			message: 'ورود ادمین انجام شد.',
			admin: { id: admin.id, username: admin.username, name: admin.name, role: admin.role },
		});
	} catch (error) {
		next(error);
	}
});

authRouter.post('/admin/logout', (req, res) => {
	endToken(req.cookies?.adminToken, 'admin');
	clearCookie(res, 'adminToken');
	res.json({ message: 'خروج ادمین انجام شد.' });
});
