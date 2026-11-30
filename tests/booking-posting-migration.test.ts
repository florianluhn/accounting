import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'acct-booking-mig-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.ATTACHMENTS_PATH = join(dir, 'attachments');
process.env.BACKUP_ENABLED = 'false';

// Production-shaped database from before booking posting accounts existed.
// Money is already stored as cents. Platforms, bookings, and journal rows must survive.
const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs();
const fixture = new SQL.Database();
fixture.run('PRAGMA foreign_keys = OFF');
fixture.run(`
	CREATE TABLE currencies (
		code TEXT PRIMARY KEY NOT NULL,
		name TEXT NOT NULL,
		symbol TEXT NOT NULL,
		exchange_rate REAL NOT NULL DEFAULT 1,
		is_default INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL DEFAULT (unixepoch()),
		updated_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
fixture.run(`INSERT INTO currencies (code, name, symbol, exchange_rate, is_default) VALUES ('USD', 'US Dollar', '$', 1, 1)`);
fixture.run(`
	CREATE TABLE gl_accounts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_number TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		type TEXT NOT NULL,
		description TEXT,
		is_active INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL DEFAULT (unixepoch()),
		updated_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
fixture.run(`
	CREATE TABLE subledger_accounts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		gl_account_id INTEGER NOT NULL,
		account_number TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		currency_code TEXT NOT NULL DEFAULT 'USD',
		description TEXT,
		is_active INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL DEFAULT (unixepoch()),
		updated_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
fixture.run(`
	CREATE TABLE journal_entries (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		entry_date INTEGER NOT NULL,
		amount INTEGER NOT NULL,
		currency_code TEXT NOT NULL,
		amount_in_usd INTEGER NOT NULL,
		debit_account_id INTEGER NOT NULL,
		credit_account_id INTEGER NOT NULL,
		description TEXT NOT NULL
	)
`);
fixture.run(`
	INSERT INTO journal_entries (id, entry_date, amount, currency_code, amount_in_usd, debit_account_id, credit_account_id, description)
	VALUES (7, 1717200000, 2500, 'USD', 2500, 1, 2, 'existing rent')
`);
fixture.run(`
	CREATE TABLE customers (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		first_name TEXT NOT NULL,
		last_name TEXT NOT NULL,
		created_at INTEGER NOT NULL DEFAULT (unixepoch()),
		updated_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
fixture.run(`INSERT INTO customers (id, first_name, last_name) VALUES (3, 'Ada', 'Guest')`);
fixture.run(`
	CREATE TABLE booking_platforms (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL UNIQUE,
		sort_order INTEGER NOT NULL DEFAULT 0,
		platform_fee_rate REAL NOT NULL DEFAULT 0,
		withholds_taxes INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
fixture.run(`INSERT INTO booking_platforms (id, name, sort_order, platform_fee_rate) VALUES (4, 'Airbnb', 1, 15.5)`);
fixture.run(`
	CREATE TABLE bookings (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		customer_id INTEGER NOT NULL,
		platform_id INTEGER NOT NULL,
		check_in_date TEXT NOT NULL,
		check_out_date TEXT NOT NULL,
		nights INTEGER NOT NULL DEFAULT 0,
		total_paid INTEGER NOT NULL DEFAULT 0,
		net_amount INTEGER NOT NULL DEFAULT 0,
		cleaning_fee INTEGER NOT NULL DEFAULT 0,
		sales_tax INTEGER NOT NULL DEFAULT 0,
		tourist_tax INTEGER NOT NULL DEFAULT 0,
		platform_fee INTEGER NOT NULL DEFAULT 0,
		rental_fee INTEGER NOT NULL DEFAULT 0,
		comment TEXT,
		added_date TEXT NOT NULL DEFAULT '2024-05-01',
		created_at INTEGER NOT NULL DEFAULT (unixepoch()),
		updated_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
fixture.run(`
	INSERT INTO bookings (id, customer_id, platform_id, check_in_date, check_out_date, nights, total_paid, rental_fee, added_date)
	VALUES (8, 3, 4, '2024-06-01', '2024-06-04', 3, 10000, 10000, '2024-05-02')
`);
fixture.run(`
	CREATE TABLE app_settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	)
`);
fixture.run(`INSERT INTO app_settings (key, value) VALUES ('money_unit', 'cents'), ('booking_cleaning_fee', '175')`);
fixture.run(`
	CREATE TABLE vendors (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL,
		created_at INTEGER NOT NULL DEFAULT (unixepoch()),
		updated_at INTEGER NOT NULL DEFAULT (unixepoch())
	)
`);
const resourceTypes = [
	'currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor',
	'customer', 'time_entry', 'inventory_category', 'inventory_item', 'fixed_asset',
	'investment', 'booking', 'booking_platform', 'budget', 'app_settings', 'financial_year',
	'material_allocation', 'user', 'api_token', 'repeating_posting'
];
fixture.run(`
	CREATE TABLE audit_logs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
		resource_type TEXT NOT NULL CHECK(resource_type IN (${resourceTypes.map((type) => `'${type}'`).join(', ')})),
		resource_id TEXT NOT NULL,
		source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
		batch_id TEXT,
		batch_summary TEXT,
		old_data TEXT,
		new_data TEXT,
		timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
		description TEXT,
		actor_user_id INTEGER,
		actor_username TEXT
	)
`);
writeFileSync(process.env.DATABASE_PATH, Buffer.from(fixture.export()));
fixture.close();

const { sqlite } = await import('../src/server/db/connection.ts');

function columns(table: string): string[] {
	const rows = sqlite.exec(`PRAGMA table_info(${table})`);
	return rows[0].values.map((row: unknown[]) => String(row[1]));
}

test('startup migration adds nullable booking posting columns without rewriting existing rows', () => {
	const platformColumns = columns('booking_platforms');
	assert.ok(platformColumns.includes('posting_debit_account_id'));
	assert.ok(platformColumns.includes('posting_credit_account_id'));
	const journalColumns = columns('journal_entries');
	assert.ok(journalColumns.includes('booking_id'));

	const platform = sqlite.exec(
		'SELECT name, platform_fee_rate, posting_debit_account_id, posting_credit_account_id FROM booking_platforms WHERE id = 4'
	);
	assert.deepEqual(platform[0].values[0], ['Airbnb', 15.5, null, null]);

	const booking = sqlite.exec(
		'SELECT customer_id, total_paid, rental_fee, added_date FROM bookings WHERE id = 8'
	);
	assert.deepEqual(booking[0].values[0], [3, 10000, 10000, '2024-05-02']);

	const entry = sqlite.exec('SELECT description, amount, booking_id FROM journal_entries WHERE id = 7');
	assert.deepEqual(entry[0].values[0], ['existing rent', 2500, null]);

	const cleaning = sqlite.exec("SELECT value FROM app_settings WHERE key = 'booking_cleaning_fee'");
	assert.equal(String(cleaning[0].values[0][0]), '175');
});
