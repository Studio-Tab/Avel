import { latinDigits } from './time.js';

// Which passwords an admin account may have. The length is checked where the password comes in (8–128).

/** The samples of the guides (public with the code) and what is tried first when guessing. */
const KNOWN = new Set(
	`choose-a-strong-password
یک رمز قوی
password password1 password12 password123 passw0rd p@ssw0rd p@ssword
12345678 123456789 1234567890 0123456789 87654321 987654321 11223344 12341234 123123123 147258369
qwertyui qwertyuiop qwerty12 qwerty123 asdfghjk asdfghjkl zxcvbnm1 1q2w3e4r 1qaz2wsx q1w2e3r4
abcd1234 abc12345 abcdefgh a1234567 a12345678 iloveyou admin123 admin1234 admin12345 administrator developer`
		.split(/\n/)
		.flatMap((line, i) => (i < 2 ? [line] : line.split(' '))),
);

/** Why this password is too easy to guess, or null. */
export function weakPassword(username: string, password: string): string | null {
	const plain = latinDigits(password).trim().toLowerCase();
	if (KNOWN.has(plain) || new Set(plain).size < 4) return 'این رمز خیلی ساده است و راحت حدس زده می‌شود؛ یک رمز دیگر بگذار.';
	// «arvin», «arvin1234», «arvin@123»
	if (plain.startsWith(username) && /^[\d\W_]{0,5}$/.test(plain.slice(username.length))) return 'رمز نباید همان نام کاربری (با چند عدد) باشد.';
	return null;
}

/** Why SEED_ADMIN_PASSWORD can't be the first (DEVELOPER) admin's password, or null when it is fine. */
export function seedPasswordProblem(username: string, password: string): string | null {
	if (password.length < 8 || password.length > 128) return 'SEED_ADMIN_PASSWORD باید تنظیم شود و بین ۸ تا ۱۲۸ کاراکتر باشد.';
	const weak = weakPassword(username, password);
	return weak && `SEED_ADMIN_PASSWORD: ${weak}`;
}
