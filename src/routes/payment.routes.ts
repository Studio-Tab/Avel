import express from 'express';
import type { Reservation } from '@prisma/client';
import { errorMessage } from '../lib/http-error.js';
import { prisma } from '../lib/prisma.js';
import { requestZarinpalPayment } from '../lib/payment.js';
import { getReservationFull } from '../services/reservation.service.js';
import { settlePayment, type PaymentResult } from '../services/payment.service.js';
import { config } from '../config.js';
import { optionalUser } from '../middleware/auth.js';
import { hasReservationAccess } from './reservation.routes.js';
import { BRAND } from '../brand.js';
import { clientKey, limit } from '../lib/rate-limit.js';

// Online payment with Zarinpal. Every trip to the gateway is its own Payment row with its own authority, so a
// customer who pays on an older gateway page (went back, pressed «پرداخت» again, paid on the first tab) is still
// found by the callback. The callback only ever changes the one payment it is about, and never overwrites a
// reservation that another callback has already confirmed.

const paymentRequestLimiter = limit({
	windowMs: 10 * 60 * 1000,
	max: 8,
	keyGenerator: (req) => `${clientKey(req)}:${req.params.reservationId}`,
	message: { message: 'تعداد درخواست پرداخت بیش از حد مجاز است.' },
});

export const paymentRouter = express.Router();

function isPayable(reservation: Pick<Reservation, 'status' | 'holdExpiresAt'>): boolean {
	// فقط نگه‌داری فعال قابل پرداخت است. PAYMENT_REVIEW یعنی پول قبلاً گرفته شده و منتظر بررسی دستیه؛
	// اجازه‌ی پرداخت دوباره یعنی دو بار پول گرفتن از مشتری
	if (reservation.status !== 'HOLD') return false;
	if (reservation.holdExpiresAt && reservation.holdExpiresAt < new Date()) return false;
	return true;
}

// مرحله ۱: شروع پرداخت - کاربر رو به درگاه زرین‌پال می‌فرسته
paymentRouter.post('/:reservationId/request', paymentRequestLimiter, optionalUser, async (req, res, next) => {
	try {
		const reservation = await getReservationFull(req.params.reservationId);
		if (!reservation) return res.status(404).json({ message: 'رزرو پیدا نشد.' });
		// قبلاً هر کسی با داشتن شناسه‌ی رزرو می‌توانست برایش درخواست پرداخت بسازد
		if (!hasReservationAccess(req, reservation)) return res.status(403).json({ message: 'دسترسی به این رزرو ندارید.' });
		if (!isPayable(reservation)) {
			if (reservation.status === 'HOLD' && reservation.holdExpiresAt && reservation.holdExpiresAt < new Date()) {
				await prisma.reservation.updateMany({ where: { id: reservation.id, status: 'HOLD' }, data: { status: 'EXPIRED' } });
			}
			return res.status(400).json({ message: 'این رزرو دیگر قابل پرداخت نیست.' });
		}

		let authority: string;
		let paymentUrl: string;
		try {
			({ authority, paymentUrl } = await requestZarinpalPayment({
				amount: reservation.totalAmount,
				description: `رزرو ${BRAND.cafeFa} · کد پیگیری ${reservation.trackingCode}`,
				callbackUrl: `${config.appUrl}/api/payments/callback`,
				mobile: reservation.customerPhone,
			}));
		} catch (gatewayError) {
			// خطای سرویس بیرونی نباید ۵۰۰ بشه؛ وگرنه در production پیامش
			// با متن عمومی جایگزین می‌شه و دلیل واقعی گم می‌شه
			console.error('درخواست پرداخت از زرین‌پال ناموفق بود:', gatewayError);
			return res.status(502).json({ message: `اتصال به درگاه پرداخت ممکن نشد: ${errorMessage(gatewayError)}` });
		}

		// The first trip uses the payment made with the hold; every later one gets its own row. Before, each new
		// trip overwrote the authority of the last one, and paying on an older gateway page was never found.
		// The unused row is claimed in the update itself: two «پرداخت» taps at once must not both write into it
		// (the first page's authority would be lost, and paying on it never found).
		const unused = reservation.payments.find((p) => p.status === 'PENDING' && !p.authority);
		const claimed = unused ? await prisma.payment.updateMany({ where: { id: unused.id, authority: null }, data: { authority } }) : { count: 0 };
		if (claimed.count === 0) {
			await prisma.payment.create({
				data: { reservationId: reservation.id, amount: reservation.totalAmount, status: 'PENDING', method: 'ZARINPAL', provider: 'zarinpal', authority },
			});
		}

		res.json({ paymentUrl });
	} catch (error) {
		next(error);
	}
});

// مرحله ۲: زرین‌پال کاربر رو به همینجا برمی‌گردونه (GET، نه fetch از فرانت)
// The address of the way back can be opened again and again: without a limit each time asked Zarinpal, which refuses a shop
// that asks too often (and then real customers' payments could not be confirmed either).
const callbackLimiter = limit({
	windowMs: 60 * 1000,
	max: 20,
	keyGenerator: (req) => `callback:${String(req.query.Authority).slice(0, 64)}`,
	handler: (_req, res) => res.redirect('/reserve/profile'),
});

paymentRouter.get('/callback', callbackLimiter, async (req, res) => {
	const { Authority: authority, Status: status } = req.query;
	const redirectTo = (id: string, result: PaymentResult) => res.redirect(`/reserve/payment?id=${encodeURIComponent(id)}&result=${result}`);

	// بدون این بررسی، Prisma فیلدِ undefined را از شرط حذف می‌کند و
	// «آخرین پرداخت کل سیستم» برگردانده می‌شود
	if (typeof authority !== 'string' || !authority.trim()) {
		return res.redirect('/reserve/payment?result=fail');
	}

	try {
		const payment = await prisma.payment.findFirst({ where: { authority }, orderBy: { createdAt: 'desc' } });
		if (!payment) return res.redirect('/reserve/payment?result=fail');
		const reservation = await prisma.reservation.findUnique({ where: { id: payment.reservationId } });
		if (!reservation) return res.redirect('/reserve/payment?result=fail');

		// idempotent: همین پرداخت قبلاً ثبت شده (مثلاً زرین‌پال دوبار callback داد یا مشتری صفحه را تازه کرد)
		if (payment.status === 'PAID') return redirectTo(reservation.id, 'success');
		if (payment.status === 'REFUND_PENDING' || payment.status === 'REFUNDED') return redirectTo(reservation.id, 'duplicate');

		if (status !== 'OK') {
			// فقط همین پرداخت، و فقط اگر هنوز در انتظار بود. پرداختِ «در حال بررسی» (احتمالاً پول کم شده) با
			// تکرار آدرس برگشت از درگاه ناموفق نمی‌شود، و رزرو دست نمی‌خورد.
			await prisma.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'FAILED' } });
			return redirectTo(reservation.id, 'fail');
		}

		return redirectTo(reservation.id, await settlePayment(payment, reservation));
	} catch (error) {
		console.error('Zarinpal callback error:', error);
		return res.redirect('/reserve/payment?result=fail');
	}
});
