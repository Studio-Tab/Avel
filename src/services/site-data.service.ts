import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

// What the public pages show from the database. Used by the API (src/routes) and by the pages the server draws
// (src/web/page-data.ts), so both always give the same.

// ─── the menu ────────────────────────────────────────────────────────────────

const VISIBLE_CATEGORY = { menuType: { isActive: true } } satisfies Prisma.CategoryWhereInput;

/** Tabs of the menu page, in the order set in the admin panel. Hidden (inactive) types are left out. */
export const publicMenuTypes = () =>
	prisma.menuType.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] });

export const publicCategories = () =>
	prisma.category.findMany({ where: VISIBLE_CATEGORY, select: { id: true, name: true, menuTypeId: true }, orderBy: { id: 'asc' } });

export async function publicProducts(categoryId?: number) {
	const products = await prisma.product.findMany({
		where: { category: VISIBLE_CATEGORY, ...(categoryId === undefined ? {} : { categoryId }) },
		select: {
			id: true,
			name: true,
			price: true,
			description: true,
			image: true,
			categoryId: true,
			// ناموجود هم در منو دیده می‌شود (با برچسب «ناموجود»)، ولی سفارش داده نمی‌شود
			isAvailable: true,
			// فقط افزودنی‌های فعال، به ترتیبی که در پنل برای همین محصول چیده شده
			addOns: {
				where: { addOn: { isActive: true } },
				orderBy: { sortOrder: 'asc' },
				select: { addOn: { select: { id: true, name: true, price: true } } },
			},
		},
		orderBy: { id: 'asc' },
	});
	return products.map(({ addOns, ...product }) => ({ ...product, addOns: addOns.map((link) => link.addOn) }));
}

export async function publicMenu() {
	const [menuTypes, categories, products] = await Promise.all([publicMenuTypes(), publicCategories(), publicProducts()]);
	return { menuTypes, categories, products };
}

export type PublicMenu = Awaited<ReturnType<typeof publicMenu>>;

// ─── reviews and hours ───────────────────────────────────────────────────────

/** Approved reviews, newest first (all of them, or one page). */
export const publicReviews = (page?: { skip: number; take: number }) =>
	prisma.review.findMany({
		where: { visible: true },
		select: { id: true, name: true, text: true, reply: true, createdAt: true },
		orderBy: { createdAt: 'desc' },
		...page,
	});

export const publicWorkingHours = () =>
	prisma.workingHour.findMany({ select: { dayOfWeek: true, opensAt: true, closesAt: true, isClosed: true }, orderBy: { dayOfWeek: 'asc' } });
