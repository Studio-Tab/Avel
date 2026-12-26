import { Prisma, type Payment, type Reservation, type ReservationStatus } from '@prisma/client';
import { errorMessage } from '../lib/http-error.js';
import { inquireZarinpalPayment, verifyZarinpalPayment, type VerifyResult } from '../lib/payment.js';
import { prisma } from '../lib/prisma.js';
import { confirmationMessage, notConfirmedMessage, sendMockSms } from '../lib/sms.js';
import { addMinutes } from '../lib/time.js';
import { serializable } from '../lib/transaction.js';
import { findConflictingReservations } from './availability.service.js';
import { appendNote, ensureInvoice } from './reservation.service.js';

// What happens to a payment once it may have been made: from the customer's way back (src/routes/payment.routes.ts) or,
// when they never came back, from reconcilePayments. Both go through settlePayment, and it is safe to do twice.

/** A reservation that is already paid for and settled: more money for it is owed back to the customer. */
function isSettled(reservation: Pick<Reservation, 'status' | 'paidAmount' | 'refundStatus'>): boolean {
	const settled: ReservationStatus[] = ['CONFIRMED', 'COMPLETED', 'NO_SHOW'];
	return settled.includes(reservation.status) || (reservation.status === 'CANCELLED' && (reservation.paidAmount > 0 || reservation.refundStatus !== 'NONE'));
}

/** The states a payment may be confirmed from (FAILED: a hold expired while the customer was on the gateway). */
const OPEN_PAYMENT: Payment['status'][] = ['PENDING', 'FAILED', 'REVIEW'];
/** Reservations a payment may still turn into PAYMENT_REVIEW; never one that is confirmed or closed. */
const REVIEWABLE: ReservationStatus[] = ['HOLD', 'EXPIRED'];

const REVIEW_NOTE = 'پرداخت بعد از پایان زمان نگه‌داری یا لغو رزرو انجام شد و رزرو خودکار تایید نشد؛ نیاز به بررسی و بازگشت وجه.';
const DUPLICATE_NOTE = 'این رزرو قبلاً پرداخت شده بود و مشتری دوباره پرداخت کرد؛ مبلغ دوم باید برگردانده شود.';
const UNKNOWN_NOTE = 'پرداخت دیگری برای این رزرو در درگاه انجام شد ولی تاییدش از زرین‌پال نرسید؛ در پنل زرین‌پال بررسی و در صورت کسر، برگردانده شود.';

type ConfirmOutcome = 'confirmed' | 'already' | 'review' | 'duplicate';

/**
 * Zarinpal confirmed this payment; records it.
 *   confirmed → the reservation is confirmed (and gets its invoice)
 *   already   → this same payment was recorded before (a repeated callback)
 *   review    → the hold had run out (or the reservation was cancelled / already in review) and the table is no
 *               longer free: PAYMENT_REVIEW, for a manager to confirm or cancel with a refund
 *   duplicate → the reservation was already paid by another payment: this one is owed back
 */
async function confirmPaid(reservationId: string, paymentId: string, refId: string | null, rawResponse: Prisma.InputJsonValue): Promise<ConfirmOutcome> {
	return serializable(async (tx): Promise<ConfirmOutcome> => {
		const [fresh, payment] = await Promise.all([tx.reservation.findUnique({ where: { id: reservationId } }), tx.payment.findUnique({ where: { id: paymentId } })]);
		if (!fresh || !payment) throw new Error('رزرو یا پرداخت پیدا نشد.');
		if (payment.status === 'PAID' || payment.status === 'REFUND_PENDING' || payment.status === 'REFUNDED') return payment.status === 'PAID' ? 'already' : 'duplicate';
		// It is already with the manager. Before, opening the way back from the gateway a second time confirmed it if the
		// table was free by then: also a booking the café had cancelled.
		if (payment.status === 'REVIEW' && payment.verifiedAt) return 'review';
		const now = new Date();

		if (isSettled(fresh)) {
			await tx.payment.update({ where: { id: payment.id }, data: { status: 'REFUND_PENDING', refId, verifiedAt: now, rawResponse } });
			await tx.reservation.update({ where: { id: fresh.id }, data: { refundStatus: 'PENDING', notes: appendNote(fresh.notes, DUPLICATE_NOTE) } });
			return 'duplicate';
		}

		// the table was not kept for this payment the whole time: confirm only if nobody else has it now.
		// PAYMENT_REVIEW is checked too: a repeated callback must not confirm a reservation whose table was taken.
		const lapsed =
			fresh.status === 'EXPIRED' ||
			fresh.status === 'PAYMENT_REVIEW' ||
			fresh.status === 'CANCELLED' ||
			(fresh.status === 'HOLD' && fresh.holdExpiresAt !== null && fresh.holdExpiresAt < now);
		// a payment found hours later (see reconcilePayments) must not confirm a visit whose time has passed
		const blocked = fresh.status === 'CANCELLED' || fresh.startAt <= now || (lapsed && (await findConflictingReservations(fresh.id, tx)).length > 0);
		if (blocked) {
			await tx.payment.update({ where: { id: payment.id }, data: { status: 'REVIEW', refId, verifiedAt: now, rawResponse } });
			await tx.reservation.update({ where: { id: fresh.id }, data: { status: 'PAYMENT_REVIEW', notes: appendNote(fresh.notes, REVIEW_NOTE) } });
			return 'review';
		}

		await tx.payment.update({ where: { id: payment.id }, data: { status: 'PAID', refId, verifiedAt: now, rawResponse } });
		// the other gateway trips of this reservation were not paid (if one still is, it comes back as a duplicate)
		await tx.payment.updateMany({ where: { reservationId: fresh.id, id: { not: payment.id }, status: 'PENDING' }, data: { status: 'FAILED' } });
		await tx.reservation.update({ where: { id: fresh.id }, data: { status: 'CONFIRMED', paidAmount: fresh.totalAmount, holdExpiresAt: null } });
		await ensureInvoice(tx, fresh);
		return 'confirmed';
	});
}

export type PaymentResult = 'success' | 'fail' | 'review' | 'duplicate';

/** Asks Zarinpal to confirm this payment and records the answer. */
export async function settlePayment(payment: Payment, reservation: Reservation): Promise<PaymentResult> {
	if (!payment.authority) return 'fail';
	let verify: VerifyResult;
	try {
		verify = await verifyZarinpalPayment({ amount: payment.amount, authority: payment.authority });
	} catch (verifyError) {
		// ممکنه پول گرفته شده باشه ولی جواب به ما نرسیده؛ حتماً باید رد بمونه
		console.error('تایید پرداخت نزد زرین‌پال شکست خورد (وضعیت پرداخت نامعلوم):', verifyError);
		await markUnknown(payment.id, reservation.id);
		return 'review';
	}
	if (!verify.ok) {
		// پیامک فقط بار اول (وقتی هنوز «در انتظار» بود)، و نه برای رزروی که با پرداخت دیگری تایید شده.
		// Before, a payment already marked as failed counted again, and every reload of the address sent one more SMS.
		const first = await prisma.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'FAILED', rawResponse: verify.raw } });
		if (first.count === 0) await prisma.payment.updateMany({ where: { id: payment.id, status: 'FAILED' }, data: { rawResponse: verify.raw } });
		else if (reservation.status === 'HOLD') {
			await sendMockSms({ phone: reservation.customerPhone, type: 'NOT_CONFIRMED', message: notConfirmedMessage(reservation) }).catch((smsError) =>
				console.error('SMS عدم تایید ارسال نشد:', smsError),
			);
		}
		return 'fail';
	}

	let outcome: ConfirmOutcome;
	try {
		outcome = await confirmPaid(reservation.id, payment.id, verify.refId, verify.raw);
	} catch (confirmError) {
		// پول گرفته شده ولی ثبت نهایی شکست خورد. اگر callback هم‌زمان دیگری همین پرداخت را ثبت کرده، همه‌چیز درست است؛
		// وگرنه پرداخت برای بررسی دستی می‌ماند. رزروی که تایید شده هرگز به «بررسی» برنمی‌گردد.
		console.error('پرداخت نزد زرین‌پال تایید شد ولی ثبت رزرو شکست خورد:', confirmError);
		const now = await prisma.payment.findUnique({ where: { id: payment.id } }).catch(() => null);
		if (now?.status === 'PAID') return 'success';
		await prisma.payment
			.updateMany({
				where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] } },
				data: { status: 'REVIEW', refId: verify.refId, rawResponse: verify.raw },
			})
			.catch((e) => console.error('ثبت وضعیت REVIEW هم شکست خورد:', e));
		await prisma.reservation
			.updateMany({ where: { id: reservation.id, status: { in: REVIEWABLE } }, data: { status: 'PAYMENT_REVIEW' } })
			.catch((e) => console.error('ثبت وضعیت PAYMENT_REVIEW هم شکست خورد:', e));
		return 'review';
	}

	if (outcome === 'confirmed') {
		try {
			await sendMockSms({ phone: reservation.customerPhone, type: 'CONFIRMATION', message: confirmationMessage(reservation) });
		} catch (smsError) {
			console.error('SMS تایید ارسال نشد (رزرو همچنان تایید شده باقی می‌ماند):', smsError);
		}
	}
	return outcome === 'confirmed' || outcome === 'already' ? 'success' : outcome;
}

/**
 * Zarinpal did not answer the verify: the money may or may not have been taken. The payment waits for a manual
 * check. A reservation still on hold goes to PAYMENT_REVIEW; one that another payment already confirmed stays
 * confirmed and is marked as possibly owing a refund (it then shows up under «نیاز به اقدام»).
 */
async function markUnknown(paymentId: string, reservationId: string): Promise<void> {
	try {
		await prisma.payment.updateMany({ where: { id: paymentId, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'REVIEW' } });
		const reservation = await prisma.reservation.findUnique({ where: { id: reservationId } });
		if (!reservation) return;
		if (isSettled(reservation)) {
			await prisma.reservation.update({ where: { id: reservation.id }, data: { refundStatus: 'PENDING', notes: appendNote(reservation.notes, UNKNOWN_NOTE) } });
		} else {
			await prisma.reservation.updateMany({ where: { id: reservation.id, status: { in: REVIEWABLE } }, data: { status: 'PAYMENT_REVIEW' } });
		}
	} catch (error) {
		console.error('ثبت وضعیت پرداخت نامعلوم ناموفق بود:', error);
	}
}

/** Zarinpal says an open payment was not made after all: what waited only because of it is let go. */
async function closeUnpaid(paymentId: string, reservationId: string, raw: Prisma.InputJsonValue): Promise<void> {
	await serializable(async (tx) => {
		// `rawResponse` also marks it as answered: it is not asked about again
		const changed = await tx.payment.updateMany({ where: { id: paymentId, status: { in: OPEN_PAYMENT }, verifiedAt: null }, data: { status: 'FAILED', rawResponse: raw } });
		if (changed.count === 0) return;
		const reservation = await tx.reservation.findUnique({ where: { id: reservationId }, include: { payments: true } });
		if (!reservation || reservation.payments.some((p) => p.status === 'REVIEW' || p.status === 'REFUND_PENDING')) return;
		if (reservation.status === 'PAYMENT_REVIEW') {
			const holds = reservation.holdExpiresAt !== null && reservation.holdExpiresAt > new Date();
			await tx.reservation.update({ where: { id: reservation.id }, data: { status: holds ? 'HOLD' : 'EXPIRED' } });
		} else if (reservation.refundStatus === 'PENDING') {
			await tx.reservation.update({ where: { id: reservation.id }, data: { refundStatus: 'NONE' } });
		}
	});
}

/** A customer still on the bank's page is left alone this long. */
const RECONCILE_AFTER_MINUTES = 5;
/** An unanswered payment is asked about for this long… */
const RECONCILE_OPEN_MINUTES = 4 * 60;
/** …and one whose money is unclear for this long. After that it is the manager's («نیاز به اقدام»). */
const RECONCILE_REVIEW_MINUTES = 24 * 60;

let reconciling = false;

/**
 * Payments nobody came back from (run every few minutes by src/server.ts). A customer who paid and then closed the page or
 * lost the connection never reached our callback: the money was taken, the booking ran out, and nobody knew. The same for
 * a payment Zarinpal did not answer about: its table stayed locked until a manager looked. Returns how many it settled.
 */
export async function reconcilePayments(now = new Date()): Promise<number> {
	if (reconciling) return 0;
	reconciling = true;
	let settled = 0;
	try {
		const payments = await prisma.payment.findMany({
			where: {
				method: 'ZARINPAL',
				authority: { not: null },
				createdAt: { lt: addMinutes(now, -RECONCILE_AFTER_MINUTES) },
				verifiedAt: null,
				OR: [
					{ status: { in: ['PENDING', 'FAILED'] }, rawResponse: { equals: Prisma.DbNull }, createdAt: { gt: addMinutes(now, -RECONCILE_OPEN_MINUTES) } },
					{ status: 'REVIEW', createdAt: { gt: addMinutes(now, -RECONCILE_REVIEW_MINUTES) } },
				],
			},
			include: { reservation: true },
			orderBy: { createdAt: 'asc' },
			take: 50,
		});
		for (const { reservation, ...payment } of payments) {
			try {
				const { status, raw } = await inquireZarinpalPayment(payment.authority as string);
				if (status === 'IN_BANK') continue;
				if (status === 'PAID' || status === 'VERIFIED') {
					const result = await settlePayment(payment, reservation);
					console.log(`پرداخت بی‌سرانجام رزرو ${reservation.trackingCode} در زرین‌پال پیدا شد: ${result}`);
				} else {
					await closeUnpaid(payment.id, reservation.id, raw);
				}
				settled += 1;
			} catch (error) {
				// the gateway is unreachable or refuses to say: the next round asks again
				console.error(`استعلام پرداخت رزرو ${reservation.trackingCode} ناموفق بود:`, errorMessage(error));
			}
		}
	} finally {
		reconciling = false;
	}
	return settled;
}
