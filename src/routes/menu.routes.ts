import { config } from '../config.js';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/prisma.js';
import { publicCategories, publicMenuTypes, publicProducts, publicReviews } from '../services/site-data.service.js';

// Public menu + reviews API (from the café template).
// Responses keep the original shapes (plain arrays) so the menu pages work unchanged.
export const menuRouter = express.Router();

const reviewLimiter = rateLimit({
	// در تست‌های خودکار همه‌ی درخواست‌ها از یک IP می‌آیند
	skip: () => config.isTest,
	windowMs: 60 * 60 * 1000,
	// Everyone on the café's Wi-Fi (and many phones behind one mobile-operator address) shares one IP: with 5 an
	// hour, the sixth guest of the evening could not leave a review. Every review waits for approval in the panel
	// anyway, so a flood only fills the «در انتظار تایید» list, never the site.
	max: 30,
	standardHeaders: true,
	legacyHeaders: false,
	message: { message: 'تعداد مجاز نظرات در این ساعت تجاوز شد. بعداً دوباره امتحان کنید.' },
});

// Same limits as the feedback form (text 100, name 64). Before, the form allowed
// 100 characters but the server accepted 500, so the two disagreed.
export const REVIEW_TEXT_MAX = 100;
export const REVIEW_NAME_MAX = 64;

type Pagination = { error: string } | { skip: number; take: number; page: number; limit: number };

function parsePagination(query: Record<string, unknown>): Pagination | null {
	if (query.page === undefined && query.limit === undefined) return null;
	const page = query.page !== undefined ? Number(query.page) : 1;
	const limit = query.limit !== undefined ? Number(query.limit) : 20;
	if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
		return { error: 'page و limit باید اعداد صحیح مثبت باشند و limit نباید بیشتر از 100 باشد.' };
	}
	return { skip: (page - 1) * limit, take: limit, page, limit };
}

// Tabs of the menu page, in the order set in the admin panel. Hidden (inactive) types are left out.
menuRouter.get('/menu-types', async (_req, res, next) => {
	try {
		res.json(await publicMenuTypes());
	} catch (error) {
		next(error);
	}
});

menuRouter.get('/categories', async (_req, res, next) => {
	try {
		res.json(await publicCategories());
	} catch (error) {
		next(error);
	}
});

menuRouter.get('/products', async (req, res, next) => {
	try {
		let categoryId: number | undefined;
		if (req.query.categoryId !== undefined) {
			categoryId = Number(req.query.categoryId);
			if (!Number.isInteger(categoryId) || categoryId < 1) return res.status(400).json({ message: 'categoryId نامعتبر است' });
		}
		res.json(await publicProducts(categoryId));
	} catch (error) {
		next(error);
	}
});

menuRouter.get('/reviews', async (req, res, next) => {
	try {
		const pagination = parsePagination(req.query);
		if (pagination && 'error' in pagination) return res.status(400).json({ message: pagination.error });
		if (!pagination) return res.json(await publicReviews());
		const [reviews, total] = await prisma.$transaction([publicReviews({ skip: pagination.skip, take: pagination.take }), prisma.review.count({ where: { visible: true } })]);
		res.json({ data: reviews, page: pagination.page, limit: pagination.limit, total });
	} catch (error) {
		next(error);
	}
});

menuRouter.post('/reviews', reviewLimiter, async (req, res, next) => {
	try {
		const { name, text } = req.body || {};
		if (typeof text !== 'string') return res.status(400).json({ message: 'متن نظر نامعتبر است' });
		if (name !== undefined && name !== null && typeof name !== 'string') return res.status(400).json({ message: 'نام نامعتبر است' });
		const cleanText = text.trim();
		const cleanName = typeof name === 'string' ? name.trim() : '';
		if (!cleanText) return res.status(400).json({ message: 'متن نظر الزامی است' });
		if (cleanText.length > REVIEW_TEXT_MAX) return res.status(400).json({ message: `متن نظر حداکثر ${REVIEW_TEXT_MAX} کاراکتر است` });
		if (cleanName.length > REVIEW_NAME_MAX) return res.status(400).json({ message: `نام حداکثر ${REVIEW_NAME_MAX} کاراکتر است` });

		const review = await prisma.review.create({ data: { name: cleanName || null, text: cleanText, visible: false } });
		res.status(201).json({ id: review.id, name: review.name, text: review.text, createdAt: review.createdAt });
	} catch (error) {
		next(error);
	}
});
