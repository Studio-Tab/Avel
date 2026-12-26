// The server must not start with unsafe settings (src/config.ts). No database needed.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedPasswordProblem } from '../src/lib/password.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (file: string) => JSON.stringify(pathToFileURL(path.join(ROOT, 'src', file)).href);
const key = () => randomBytes(32).toString('hex');
const SAMPLE = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
const sample = (name: string) => SAMPLE.match(new RegExp(`^${name}="(.*)"`, 'm'))![1];

type Env = Record<string, string>;
/** A demo's settings: everything in order. */
const DEMO: Env = {
	NODE_ENV: 'production',
	DEMO_MODE: 'true',
	SMS_MODE: 'console',
	DATABASE_URL: 'postgresql://x:x@localhost:1/x',
	APP_URL: 'https://example.ir',
	TRUST_PROXY: '1',
	JWT_SECRET: key(),
	ADMIN_JWT_SECRET: key(),
	PAYMENT_MODE: 'sandbox',
	HOST: '',
	ZARINPAL_MERCHANT_ID: '',
};
/** A real café's, all right but for the SMS provider, which is not written yet. */
const CAFE: Env = { DEMO_MODE: '', PAYMENT_MODE: 'live', ZARINPAL_MERCHANT_ID: '12345678-1234-1234-1234-123456789012', SMS_MODE: 'smsir' };
/** `npm run dev` on a computer without secrets. */
const DEV: Env = { NODE_ENV: 'development', DEMO_MODE: '', APP_URL: 'http://localhost:3000', JWT_SECRET: '', ADMIN_JWT_SECRET: '' };

/** Runs a line of code with these variables; '' counts as not set (and keeps a local .env from filling it in). */
function run(env: Env, code: string): { ok: boolean; stdout: string; output: string } {
	const done = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
		cwd: ROOT,
		env: { ...process.env, ...DEMO, ...env },
		encoding: 'utf8',
	});
	return { ok: done.status === 0, stdout: done.stdout, output: done.stderr + done.stdout };
}
const start = (env: Env) => run(env, `const { config } = await import(${source('config.ts')}); console.log('@' + JSON.stringify(config))`);
const settings = (env: Env) => {
	const { ok, stdout, output } = start(env);
	assert.ok(ok, output);
	return JSON.parse(stdout.slice(stdout.indexOf('@') + 1));
};
/** Refused, and for this reason only: a second line would mean a check that fires on good settings. */
function refused(env: Env, reason: RegExp): void {
	const { ok, output } = start(env);
	assert.ok(!ok, `started with ${JSON.stringify(env)}`);
	const lines = [...new Set(output.split('\n').filter((line) => line.startsWith('  • ')))];
	assert.equal(lines.length, 1, output);
	assert.match(lines[0], reason);
}

describe('settings the server refuses', () => {
	test('good settings start', () => {
		assert.equal(settings({}).isDemo, true);
		settings({ APP_URL: 'http://localhost:3000' }); // a demo tried on this computer
	});

	test('a missing, sample, short, guessable or shared key', () => {
		for (const name of ['JWT_SECRET', 'ADMIN_JWT_SECRET']) {
			refused({ [name]: '' }, new RegExp(`• ${name} تنظیم نشده`));
			refused({ [name]: sample(name) }, new RegExp(`• ${name} .*نمونه`));
			refused({ [name]: key().slice(0, 31) }, new RegExp(`• ${name} .*۳۲`));
			refused({ [name]: 'ab'.repeat(20) }, new RegExp(`• ${name} .*حدس`));
		}
		refused({ JWT_SECRET: DEMO.ADMIN_JWT_SECRET }, /فرق/);
		refused({ JWT_SECRET: ` ${DEMO.ADMIN_JWT_SECRET} ` }, /فرق/);
	});

	test('an address that is not the https address of the site', () => {
		for (const url of ['', 'example.ir', 'ftp://example.ir']) refused({ APP_URL: url }, /APP_URL/);
		refused({ APP_URL: 'http://example.ir' }, /https/);
		for (const end of ['/reserve', '/?a=1', '/#x']) refused({ APP_URL: `https://example.ir${end}` }, /دامنه/);
	});

	test('an address with a slash at the end still makes a right payment address', () => {
		assert.equal(settings({ APP_URL: 'https://example.ir/' }).appUrl, 'https://example.ir');
	});

	test('a proxy count that would be read as something else, and the sample database', () => {
		for (const value of ['true', '-1', '1.5', '۱']) refused({ TRUST_PROXY: value }, /TRUST_PROXY/);
		assert.equal(settings({ TRUST_PROXY: '2' }).trustProxyHops, 2);
		refused({ DATABASE_URL: '' }, /DATABASE_URL/);
		refused({ DATABASE_URL: sample('DATABASE_URL') }, /DATABASE_URL.*نمونه/);
	});

	test('a real café without real SMS or real payments; a demo with real payments', () => {
		for (const mode of ['', 'console', 'smsir']) refused({ ...CAFE, SMS_MODE: mode }, /پیامک/);
		const wrong = start({ ...CAFE, PAYMENT_MODE: 'sandbox', ZARINPAL_MERCHANT_ID: 'x', APP_URL: 'https://localhost' });
		assert.ok(!wrong.ok);
		// everything at once, not one problem per restart
		for (const reason of [/PAYMENT_MODE باید/, /ZARINPAL_MERCHANT_ID باید/, /پیامک/, /همین کامپیوتر/]) assert.match(wrong.output, reason);
		refused({ PAYMENT_MODE: 'live' }, /DEMO_MODE/);
	});

	test('a site on the internet that is not in production', () => {
		for (const mode of ['', 'development', 'test']) refused({ ...DEV, NODE_ENV: mode, APP_URL: 'https://example.ir' }, /production/);
		for (const mode of ['Production', 'prod', 'production ']) refused({ ...DEV, NODE_ENV: mode }, /NODE_ENV/);
	});

	test('the message never shows a secret', () => {
		const secret = key().slice(0, 20);
		assert.ok(!start({ JWT_SECRET: secret }).output.includes(secret));
	});
});

describe('on a developer’s computer', () => {
	test('it starts, also for a phone on the same Wi-Fi', () => {
		for (const url of ['', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://192.168.1.5:3000', 'http://172.20.10.2:3000', 'http://my-pc:3000']) {
			settings({ ...DEV, APP_URL: url });
		}
		settings({ ...DEV, NODE_ENV: '' });
	});

	test('without keys, it makes up new ones instead of a public default', () => {
		const [first, second] = [settings(DEV), settings(DEV)];
		for (const name of ['jwtSecret', 'adminJwtSecret']) {
			assert.match(first[name], /^[0-9a-f]{64}$/);
			assert.notEqual(first[name], second[name]);
		}
		assert.notEqual(first.jwtSecret, first.adminJwtSecret);
	});
});

test('in production nobody reaches the server around the proxy; a phone on the Wi-Fi reaches a developer’s', () => {
	assert.equal(settings({}).host, '127.0.0.1');
	assert.equal(settings({ TRUST_PROXY: '2' }).host, '127.0.0.1');
	assert.equal(settings({ HOST: '0.0.0.0' }).host, '0.0.0.0');
	assert.equal(settings({ TRUST_PROXY: '0' }).host, undefined, 'no proxy: it is the one that answers visitors');
	assert.equal(settings(DEV).host, undefined);
});

test('the packages: the lock file fits package.json, comes from npm only, and has no known-bad version', () => {
	const read = (name: string) => JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'));
	const manifest = read('package.json');
	const { packages } = read('package-lock.json') as { packages: Record<string, { version: string; resolved?: string; integrity?: string; dependencies?: object; devDependencies?: object }> };
	// one updated without the other: `npm ci` refuses, and the server gets other versions than were tested
	assert.deepEqual(packages[''].dependencies, manifest.dependencies);
	assert.deepEqual(packages[''].devDependencies, manifest.devDependencies);
	// the first version without the holes found in December 2026 (`npm audit` in CI finds the next ones)
	const SAFE: Record<string, string> = { sharp: '0.35.6', multer: '2.5.0', 'body-parser': '1.20.9', qs: '6.16.3', vite: '6.4.6' };
	const number = (version: string) => version.split(/[.-]/).slice(0, 3).reduce((sum, part) => sum * 10_000 + Number(part), 0);
	for (const [where, item] of Object.entries(packages)) {
		if (!where) continue;
		assert.match(item.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, where);
		assert.match(item.integrity ?? '', /^sha512-/, where);
		const safe = SAFE[where.split('node_modules/').pop()!];
		if (safe) assert.ok(number(item.version) >= number(safe), `${where} ${item.version} < ${safe}`);
	}
});

test('the first admin can not have a public or guessable password', () => {
	for (const password of ['', '1234567', 'x'.repeat(129), sample('SEED_ADMIN_PASSWORD'), 'یک رمز قوی', 'Developer', 'developer ', 'developer@123', '۱۲۳۴۵۶۷۸', 'Password123', 'abababab']) {
		assert.ok(seedPasswordProblem('developer', password), password);
	}
	for (const password of ['یک-رمز-خوب-42', 'Good-one-4821', 'developers-like-tea']) assert.equal(seedPasswordProblem('developer', password), null, password);
});

test('limits count an IPv6 visitor by their network, not by each of their addresses', async () => {
	const { clientKey } = await import('../src/lib/rate-limit.js');
	const key = (ip?: string) => clientKey({ ip });
	assert.equal(key('5.6.7.8'), '5.6.7.8');
	assert.equal(key('::ffff:5.6.7.8'), '5.6.7.8');
	assert.equal(key('2001:db8:1:2::1'), key('2001:db8:1:2:aaaa:bbbb:cccc:dddd'));
	assert.equal(key('2001:db8:1:200::1'), key('2001:0DB8:1:2ff::9'));
	assert.notEqual(key('2001:db8:1:200::1'), key('2001:db8:1:300::1'));
	assert.notEqual(key('2001:db8::1'), key('2001:db9::1'));
	assert.notEqual(key('::1'), key('2001:db8::1'));
	// one shared helper: a limit written without it would count by the full address again
	const files = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).map(String).filter((name) => name.endsWith('.ts') && !name.endsWith('rate-limit.ts'));
	for (const name of files) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'src', name), 'utf8'), /from 'express-rate-limit'/, name);
});

test('database copies, keys and .env files can not be committed', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avel-ignore-'));
	try {
		execFileSync('git', ['init', '-q', dir]);
		fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(dir, '.gitignore'));
		const ignored = (file: string) => spawnSync('git', ['check-ignore', '-q', file], { cwd: dir }).status === 0;
		for (const file of ['.env', '.env.production', 'root-backup.dump', 'deploy/avel.dump.gz', 'server.pem', 'server.key']) assert.ok(ignored(file), file);
		for (const file of ['.env.example', 'prisma/migrations/1/migration.sql', 'src/config.ts']) assert.ok(!ignored(file), file);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
