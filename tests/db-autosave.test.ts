import assert from 'node:assert/strict';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	statSync,
	unlinkSync,
	utimesSync
} from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import initSqlJs from 'sql.js';

const dir = mkdtempSync(join(tmpdir(), 'acct-autosave-'));
const databasePath = join(dir, 'accounting.db');
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = databasePath;
process.env.ATTACHMENTS_PATH = join(dir, 'attachments');
delete process.env.DEBUG_DB;

const { saveDatabase, sqlite, withTransaction } = await import('../src/server/db/connection.ts');

const quietStamp = new Date('2020-01-01T00:00:00.000Z');

function touchOld(): void {
	utimesSync(databasePath, quietStamp, quietStamp);
}

function assertUntouched(): void {
	assert.equal(statSync(databasePath).mtimeMs, quietStamp.getTime());
}

async function settingOnDisk(key: string): Promise<string | null> {
	const SQL = await initSqlJs();
	const file = new SQL.Database(readFileSync(databasePath));
	try {
		const rows = file.exec(`SELECT value FROM app_settings WHERE key = '${key}'`);
		if (rows.length === 0 || rows[0].values.length === 0) return null;
		return String(rows[0].values[0][0]);
	} finally {
		file.close();
	}
}

function capture(
	stream: 'log' | 'error',
	fn: () => Promise<void>
): Promise<string[]> {
	const lines: string[] = [];
	const original = console[stream];
	console[stream] = (...args: unknown[]) => {
		lines.push(args.map((arg) => String(arg)).join(' '));
	};
	return fn()
		.then(() => lines)
		.finally(() => {
			console[stream] = original;
		});
}

test('unchanged saves do not rewrite, and a real change still reaches disk', async () => {
	assert.equal(existsSync(databasePath), true);

	touchOld();
	await saveDatabase();
	assertUntouched();

	const quietInsert = await capture('log', async () => {
		sqlite.run(`INSERT INTO app_settings (key, value) VALUES ('autosave_probe', '1')`);
		await saveDatabase();
	});
	assert.equal(
		quietInsert.some((line) => /Saved database|skipped disk write|Currencies count|Write complete|Verified file size/.test(line)),
		false
	);
	assert.equal(await settingOnDisk('autosave_probe'), '1');
	assert.ok(statSync(databasePath).mtimeMs > quietStamp.getTime());
	assert.equal(statSync(databasePath).mode & 0o777, 0o600);

	touchOld();
	sqlite.exec('SELECT COUNT(*) FROM app_settings');
	sqlite.exec('PRAGMA integrity_check');
	await saveDatabase();
	assertUntouched();

	touchOld();
	await assert.rejects(
		() =>
			withTransaction(async () => {
				sqlite.run(`INSERT INTO app_settings (key, value) VALUES ('should_rollback', '1')`);
				throw new Error('nope');
			}),
		/nope/
	);
	assert.equal(await settingOnDisk('should_rollback'), null);
	assertUntouched();

	await withTransaction(async () => {
		sqlite.run(`INSERT INTO app_settings (key, value) VALUES ('committed', '1')`);
	});
	assert.equal(await settingOnDisk('committed'), '1');

	sqlite.run(`INSERT INTO app_settings (key, value) VALUES ('after_fail', '1')`);
	unlinkSync(databasePath);
	mkdirSync(databasePath);
	const failures = await capture('error', async () => {
		await assert.rejects(() => saveDatabase());
	});
	assert.equal(existsSync(join(dir, 'accounting.db')), true);
	assert.equal(statSync(databasePath).isDirectory(), true);
	rmdirSync(databasePath);
	assert.ok(failures.some((line) => line.includes('Database file write failed')));
	assert.ok(failures.some((line) => line.includes('failed after one retry')));
	await saveDatabase();
	assert.equal(statSync(databasePath).isFile(), true);
	assert.equal(await settingOnDisk('after_fail'), '1');
	assert.equal(await settingOnDisk('autosave_probe'), '1');

	unlinkSync(databasePath);
	await saveDatabase();
	assert.equal(await settingOnDisk('committed'), '1');

	touchOld();
	process.env.DEBUG_DB = '1';
	const skipped = await capture('log', async () => {
		await saveDatabase();
	});
	assertUntouched();
	assert.ok(skipped.some((line) => line.includes('skipped disk write')));
	assert.equal(
		skipped.some((line) =>
			/Currencies count|saveDatabase called from|Saving database to|Write complete|Verified file size|Database page count/.test(
				line
			)
		),
		false
	);

	const saved = await capture('log', async () => {
		sqlite.run(`INSERT INTO app_settings (key, value) VALUES ('debug_probe', '1')`);
		await saveDatabase();
	});
	delete process.env.DEBUG_DB;
	assert.ok(saved.some((line) => line.includes('Saved database')));
	assert.equal(await settingOnDisk('debug_probe'), '1');
});
