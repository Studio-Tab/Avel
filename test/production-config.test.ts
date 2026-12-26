// The server must not start in production with unsafe settings (src/config.ts). No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = pathToFileURL(path.join(ROOT, 'src', 'config.ts')).href;

/** A demo's settings: everything in order. */
const GOOD = {
	NODE_ENV: 'production',
	DEMO_MODE: 'true',
	SMS_MODE: 'console',
	DATABASE_URL: 'postgresql://x',
	APP_URL: 'https://example.ir',
	JWT_SECRET: 'a'.repeat(40),
	ADMIN_JWT_SECRET: 'b'.repeat(40),
	PAYMENT_MODE: '',
	ZARINPAL_MERCHANT_ID: '',
};

/** Loads the config with these variables; '' counts as not set (and keeps a local .env from filling it in). */
function start(env: Record<string, string>): { ok: boolean; output: string } {
	const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `await import(${JSON.stringify(CONFIG)})`], {
		cwd: ROOT,
		env: { ...process.env, ...GOOD, ...env },
		encoding: 'utf8',
	});
	return { ok: run.status === 0, output: run.stderr + run.stdout };
}

test('production refuses unsafe settings, each with its reason', () => {
	const demo = start({});
	assert.ok(demo.ok, demo.output);
	const refused: [Record<string, string>, RegExp][] = [
		[{ JWT_SECRET: '' }, /JWT_SECRET/],
		[{ ADMIN_JWT_SECRET: 'change-me-admin-secret-at-least-32-characters' }, /نمونه/],
		[{ JWT_SECRET: 'short' }, /۳۲/],
		[{ JWT_SECRET: 'b'.repeat(40) }, /فرق/],
		[{ APP_URL: 'http://example.ir' }, /https/],
		[{ APP_URL: 'example.ir' }, /https/],
		// a real café: no SMS provider is connected yet, whatever SMS_MODE says
		[{ DEMO_MODE: '', PAYMENT_MODE: 'live', ZARINPAL_MERCHANT_ID: 'x', SMS_MODE: '' }, /پیامک/],
		[{ DEMO_MODE: '', PAYMENT_MODE: 'live', ZARINPAL_MERCHANT_ID: 'x', SMS_MODE: 'smsir' }, /پیامک/],
	];
	for (const [env, reason] of refused) {
		const result = start(env);
		assert.ok(!result.ok, `started with ${JSON.stringify(env)}`);
		assert.match(result.output, reason);
	}
});
