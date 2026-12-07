import { config as loadEnv } from 'dotenv';
import initSqlJs from 'sql.js';
import { migrate as runDrizzleMigrations } from 'drizzle-orm/sql-js/migrator';
import { migrateMoneyUnits } from './money-migration.js';
import { drizzle } from 'drizzle-orm/sql-js';
import * as schema from './schema.js';
import { chmod, copyFile, mkdir, readFile, stat } from 'fs/promises';
import { dirname, resolve } from 'path';
import { existsSync } from 'fs';
import {
	acquireDatabaseLock,
	atomicWriteDatabase,
	databaseSnapshotHash,
	releaseDatabaseLock,
	writeWithOneRetry
} from './db-file.js';

// Scripts import this module directly and do not load config.ts. Do not override
// a DATABASE_PATH the caller already set (tests do that before importing).
loadEnv({ quiet: true });

const DATABASE_PATH = resolve(process.env.DATABASE_PATH || './data/accounting.db');

// Ensure data directory exists
await mkdir(dirname(DATABASE_PATH), { recursive: true });

// One live process per database file. A second start (update script, a restart
// that loses the port race, another PM2 copy) must not load and overwrite it.
process.on('exit', () => {
	try {
		releaseDatabaseLock(DATABASE_PATH);
	} catch {
		/* the process is already exiting */
	}
});
try {
	acquireDatabaseLock(DATABASE_PATH);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
if (process.env.NODE_ENV !== 'test') {
	console.log(`✓ Database lock held by pid ${process.pid} (${DATABASE_PATH}.lock)`);
}

// Initialize SQL.js
const SQL = await initSqlJs();

// Load or create database
let sqlite: any;

if (existsSync(DATABASE_PATH)) {
	// Load existing database
	const buffer = await readFile(DATABASE_PATH);
	console.log(`Loading database from ${DATABASE_PATH}, file size: ${buffer.byteLength} bytes`);
	sqlite = new SQL.Database(buffer);
	console.log('✓ Database loaded from', DATABASE_PATH);

	// Debug: check what's in the loaded database
	const tablesResult = sqlite.exec("SELECT name FROM sqlite_master WHERE type='table'");
	const tables = tablesResult.length > 0 ? tablesResult[0].values.map((v: unknown[]) => v[0]).join(', ') : 'none';
	console.log('Tables in loaded database:', tables);
} else {
	// Create new database
	sqlite = new SQL.Database();
	console.log('✓ New database created');
}

// Enable foreign keys
sqlite.run('PRAGMA foreign_keys = ON');

// Create Drizzle instance
export const db = drizzle(sqlite, { schema });

// ========================================
// Utility Functions
// ========================================

/**
 * One in-process writer at a time. Nested calls (save inside a transaction) run inline.
 * Concurrent requests wait, so autosave cannot persist a transaction halfway.
 *
 * Every in-process save goes through here:
 * - saveDatabase (request handlers, autosave, shutdown, startup)
 * - withTransaction (commits, then persists)
 * - backupDatabaseFile (copies the file only after any in-flight save finishes)
 * getDatabaseSize() exports memory and does not write. The nightly backup copies
 * the file after saveDatabase(). migrateMoneyUnits() persists only during this
 * startup, before listen(), using the same atomic replace.
 *
 * A save whose exported bytes match the last successful write leaves the file
 * alone when that file is still present and the same size. The hash is stored
 * only after the atomic replace returns, so a failed write is tried again.
 */
let writeDepth = 0;
let writeTail: Promise<void> = Promise.resolve();

function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
	if (writeDepth > 0) return fn();
	const prev = writeTail;
	let release: () => void = () => {};
	writeTail = new Promise<void>((resolve) => {
		release = resolve;
	});
	return prev.then(async () => {
		writeDepth++;
		try {
			return await fn();
		} finally {
			writeDepth--;
			release();
		}
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Off unless DEBUG_DB=1. Routine saves must not fill PM2 stdout. */
function dbDebug(message: string): void {
	if (process.env.DEBUG_DB === '1') {
		console.log(`[${new Date().toISOString()}] ${message}`);
	}
}

/** Hash of the last snapshot that atomicWriteDatabase finished writing. */
let lastPersistedHash: string | null = null;

async function snapshotAlreadyOnDisk(data: Uint8Array, hash: string): Promise<boolean> {
	if (lastPersistedHash !== hash) return false;
	try {
		const info = await stat(DATABASE_PATH);
		return info.isFile() && info.size === data.byteLength;
	} catch {
		return false;
	}
}

async function writeDatabaseFile(): Promise<void> {
	const data = sqlite.export();
	const hash = databaseSnapshotHash(data);
	if (await snapshotAlreadyOnDisk(data, hash)) {
		dbDebug(`Database unchanged (${data.byteLength} bytes); skipped disk write`);
		return;
	}
	await atomicWriteDatabase(DATABASE_PATH, data);
	lastPersistedHash = hash;
	dbDebug(`Saved database (${data.byteLength} bytes)`);
}

/**
 * Persist the in-memory database. Retries the file write once.
 * After a SQL commit, a second failure is logged and swallowed: the rows are
 * already committed, and a 500 would tell the client to retry a posting that
 * succeeded. Autosave tries the file again.
 */
async function persistDatabaseFile(afterCommit: boolean): Promise<void> {
	const result = await writeWithOneRetry(
		() => writeDatabaseFile(),
		(error) => {
			console.error(
				`[${new Date().toISOString()}] Database file write failed (${errorText(error)}). Retrying the file write once.`
			);
		}
	);
	if (result.ok) {
		if (result.retried) {
			console.error(`[${new Date().toISOString()}] Database file write succeeded on retry.`);
		}
		return;
	}
	const first = errorText(result.firstError);
	const second = errorText(result.retryError);
	if (afterCommit) {
		console.error(
			`[${new Date().toISOString()}] SQL commit succeeded but saving ${DATABASE_PATH} failed after one retry (${second}). The changes were NOT rolled back and remain in memory. This request succeeds so the client is not told that nothing was saved. The next save will try again. First error: ${first}`
		);
		return;
	}
	console.error(
		`[${new Date().toISOString()}] Database file write failed after one retry (${second}). First error: ${first}`
	);
	throw result.retryError instanceof Error ? result.retryError : new Error(second);
}

/**
 * Save database to disk. Atomic replace, mode 0600, serialized with other writers.
 * No-op while a transaction is open; the transaction commits the file itself.
 */
export async function saveDatabase(): Promise<void> {
	if (writeDepth > 0) return;
	await runExclusive(() => persistDatabaseFile(false));
}

/** Run several statements as one SQLite transaction and persist only on success. */
export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
	return runExclusive(async () => {
		sqlite.run('BEGIN');
		try {
			const result = await fn();
			sqlite.run('COMMIT');
			await persistDatabaseFile(true);
			return result;
		} catch (error) {
			try {
				sqlite.run('ROLLBACK');
			} catch {
				/* already rolled back */
			}
			throw error;
		}
	});
}

export async function backupDatabaseFile(reason: string): Promise<string | null> {
	return runExclusive(async () => {
		if (!existsSync(DATABASE_PATH)) return null;
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const dest = `${DATABASE_PATH}.${reason}-${stamp}.bak`;
		await copyFile(DATABASE_PATH, dest);
		await chmod(dest, 0o600);
		console.log(`✓ Database backup written to ${dest}`);
		return dest;
	});
}

/**
 * Run database integrity check
 */
export function checkIntegrity(): boolean {
	const result = sqlite.exec('PRAGMA integrity_check');
	if (result.length > 0 && result[0].values.length > 0) {
		return result[0].values[0][0] === 'ok';
	}
	return true;
}

/**
 * Optimize database
 */
export function optimize(): void {
	sqlite.run('PRAGMA optimize');
}

/**
 * Get database file size in bytes
 */
export function getDatabaseSize(): number {
	const data = sqlite.export();
	return data.byteLength;
}

/**
 * Close database connection and save to disk
 */
export async function closeDatabase(): Promise<void> {
	await saveDatabase();
	sqlite.close();
}

// Every 5 seconds, write the in-memory database when its snapshot differs from
// the last successful write. An unchanged tick does not rewrite the file or log.
let saveTimer: NodeJS.Timeout;
function startAutoSave() {
	saveTimer = setInterval(async () => {
		try {
			await saveDatabase();
		} catch (error) {
			console.error('Auto-save failed:', error);
		}
	}, 5000);
}

export function stopAutoSave() {
	if (saveTimer) {
		clearInterval(saveTimer);
	}
}

// Only start auto-save if not running as a script (migration, seed, etc.).
// Shutdown itself lives in the server entrypoint so a second SIGINT handler
// cannot exit before this save finishes. The lock is released on `exit`.
const isScript = process.argv[1]?.includes('scripts');
const isTest = process.env.NODE_ENV === 'test';
if (!isScript && !isTest) {
	startAutoSave();
}

// ========================================
// Migrations
// ========================================

/**
 * Run audit logs table migration
 */
function migrateAuditLogs(): void {
	try {
		// Check if audit_logs table exists
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);

		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating audit_logs table...');

			// Create audit_logs table
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS audit_logs (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
					resource_type TEXT NOT NULL CHECK(resource_type IN ('currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment')),
					resource_id TEXT NOT NULL,
					source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
					batch_id TEXT,
					batch_summary TEXT,
					old_data TEXT,
					new_data TEXT,
					timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
					description TEXT
				)
			`);

			// Create indexes
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');

			console.log('✓ audit_logs table created successfully');
		} else {
			console.log('✓ audit_logs table already exists');
		}
	} catch (error) {
		console.error('Failed to create audit_logs table:', error);
		throw error;
	}
}

/**
 * Run vendors table migration
 */
function migrateVendors(): void {
	try {
		// Check if vendors table exists
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='vendors'"
		);

		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating vendors table...');

			sqlite.run(`
				CREATE TABLE IF NOT EXISTS vendors (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL,
					address TEXT,
					phone TEXT,
					email TEXT,
					website TEXT,
					comments TEXT,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);

			sqlite.run('CREATE INDEX IF NOT EXISTS idx_vendors_name ON vendors(name)');

			// Create timestamp trigger for vendors
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_vendors_timestamp
				AFTER UPDATE ON vendors
				FOR EACH ROW
				BEGIN
					UPDATE vendors SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);

			console.log('✓ vendors table created successfully');
		} else {
			console.log('✓ vendors table already exists');
		}

		// Add vendor_id column to journal_entries if it doesn't exist
		const columns = sqlite.exec('PRAGMA table_info(journal_entries)');
		const hasVendorId = columns.length > 0 &&
			columns[0].values.some((col: any) => col[1] === 'vendor_id');

		if (!hasVendorId) {
			console.log('Adding vendor_id column to journal_entries...');
			sqlite.run('ALTER TABLE journal_entries ADD COLUMN vendor_id INTEGER REFERENCES vendors(id) ON DELETE SET NULL');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_journal_entries_vendor ON journal_entries(vendor_id)');
			console.log('✓ vendor_id column added to journal_entries');
		}

		// Update audit_logs CHECK constraint to include 'vendor'
		const auditCheck = sqlite.exec(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);
		if (auditCheck.length > 0 && auditCheck[0].values.length > 0) {
			const createSql = auditCheck[0].values[0][0] as string;
			if (!createSql.includes("'vendor'")) {
				console.log('Updating audit_logs to support vendor resource type...');
				sqlite.run(`
					CREATE TABLE IF NOT EXISTS audit_logs_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
						resource_type TEXT NOT NULL CHECK(resource_type IN ('currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor')),
						resource_id TEXT NOT NULL,
						source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
						batch_id TEXT,
						batch_summary TEXT,
						old_data TEXT,
						new_data TEXT,
						timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
						description TEXT
					)
				`);
				sqlite.run('INSERT INTO audit_logs_new SELECT * FROM audit_logs');
				sqlite.run('DROP TABLE audit_logs');
				sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
				console.log('✓ audit_logs updated to support vendor resource type');
			}
		}
	} catch (error) {
		console.error('Failed to migrate vendors:', error);
		throw error;
	}
}

/**
 * Run time_entries table migration
 */
function migrateTimeEntries(): void {
	try {
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='time_entries'"
		);

		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating time_entries table...');

			sqlite.run(`
				CREATE TABLE IF NOT EXISTS time_entries (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					entry_date INTEGER NOT NULL,
					hours INTEGER NOT NULL DEFAULT 0,
					minutes INTEGER NOT NULL DEFAULT 0,
					activity TEXT NOT NULL,
					description TEXT,
					who TEXT NOT NULL,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);

			sqlite.run('CREATE INDEX IF NOT EXISTS idx_time_entries_date ON time_entries(entry_date)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_time_entries_who ON time_entries(who)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_time_entries_activity ON time_entries(activity)');

			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_time_entries_timestamp
				AFTER UPDATE ON time_entries
				FOR EACH ROW
				BEGIN
					UPDATE time_entries SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);

			console.log('✓ time_entries table created successfully');
		} else {
			console.log('✓ time_entries table already exists');
		}

		// Update audit_logs CHECK constraint to include 'time_entry'
		const auditCheck = sqlite.exec(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);
		if (auditCheck.length > 0 && auditCheck[0].values.length > 0) {
			const createSql = auditCheck[0].values[0][0] as string;
			if (!createSql.includes("'time_entry'")) {
				console.log('Updating audit_logs to support time_entry resource type...');
				sqlite.run(`
					CREATE TABLE IF NOT EXISTS audit_logs_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
						resource_type TEXT NOT NULL CHECK(resource_type IN ('currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor', 'time_entry')),
						resource_id TEXT NOT NULL,
						source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
						batch_id TEXT,
						batch_summary TEXT,
						old_data TEXT,
						new_data TEXT,
						timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
						description TEXT
					)
				`);
				sqlite.run('INSERT INTO audit_logs_new SELECT * FROM audit_logs');
				sqlite.run('DROP TABLE audit_logs');
				sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
				console.log('✓ audit_logs updated to support time_entry resource type');
			}
		}
	} catch (error) {
		console.error('Failed to migrate time_entries:', error);
		throw error;
	}
}

/**
 * Run customers table migration
 */
function migrateCustomers(): void {
	try {
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='customers'"
		);

		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating customers table...');

			sqlite.run(`
				CREATE TABLE IF NOT EXISTS customers (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					first_name TEXT NOT NULL,
					last_name TEXT NOT NULL,
					email TEXT,
					phone TEXT,
					country TEXT,
					state TEXT,
					zip_code TEXT,
					city TEXT,
					street TEXT,
					street_number TEXT,
					contact_method TEXT,
					comment TEXT,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);

			sqlite.run('CREATE INDEX IF NOT EXISTS idx_customers_last_name ON customers(last_name)');

			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_customers_timestamp
				AFTER UPDATE ON customers
				FOR EACH ROW
				BEGIN
					UPDATE customers SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);

			console.log('✓ customers table created successfully');
		} else {
			console.log('✓ customers table already exists');
		}

		// Add street / street_number columns if missing (for existing databases)
		const custCols = sqlite.exec('PRAGMA table_info(customers)');
		if (custCols.length > 0) {
			const colNames = custCols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('street')) {
				sqlite.run('ALTER TABLE customers ADD COLUMN street TEXT');
				console.log('✓ Added street to customers');
			}
			if (!colNames.includes('street_number')) {
				sqlite.run('ALTER TABLE customers ADD COLUMN street_number TEXT');
				console.log('✓ Added street_number to customers');
			}
		}

		// Update audit_logs CHECK constraint to include 'customer'
		const auditCheck = sqlite.exec(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);
		if (auditCheck.length > 0 && auditCheck[0].values.length > 0) {
			const createSql = auditCheck[0].values[0][0] as string;
			if (!createSql.includes("'customer'")) {
				console.log('Updating audit_logs to support customer resource type...');
				sqlite.run(`
					CREATE TABLE IF NOT EXISTS audit_logs_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
						resource_type TEXT NOT NULL CHECK(resource_type IN ('currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor', 'customer', 'time_entry')),
						resource_id TEXT NOT NULL,
						source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
						batch_id TEXT,
						batch_summary TEXT,
						old_data TEXT,
						new_data TEXT,
						timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
						description TEXT
					)
				`);
				sqlite.run('INSERT INTO audit_logs_new SELECT * FROM audit_logs');
				sqlite.run('DROP TABLE audit_logs');
				sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
				console.log('✓ audit_logs updated to support customer resource type');
			}
		}
	} catch (error) {
		console.error('Failed to migrate customers:', error);
		throw error;
	}
}

/**
 * Run inventory tables migration
 */
function migrateInventory(): void {
	try {
		// inventory_categories
		const catCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_categories'"
		);
		if (catCheck.length === 0 || catCheck[0].values.length === 0) {
			console.log('Creating inventory_categories table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS inventory_categories (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL,
					description TEXT,
					asset_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id) ON DELETE RESTRICT,
					field_definitions TEXT NOT NULL DEFAULT '[]',
					value_formula TEXT NOT NULL DEFAULT '0',
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_inventory_categories_name ON inventory_categories(name)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_inventory_categories_account ON inventory_categories(asset_account_id)');
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_inventory_categories_timestamp
				AFTER UPDATE ON inventory_categories
				FOR EACH ROW
				BEGIN
					UPDATE inventory_categories SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);
			console.log('✓ inventory_categories table created');
		} else {
			console.log('✓ inventory_categories table already exists');
		}

		// inventory_items
		const itemCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_items'"
		);
		if (itemCheck.length === 0 || itemCheck[0].values.length === 0) {
			console.log('Creating inventory_items table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS inventory_items (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					category_id INTEGER NOT NULL REFERENCES inventory_categories(id) ON DELETE CASCADE,
					name TEXT NOT NULL,
					field_values TEXT NOT NULL DEFAULT '{}',
					total_value REAL NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_inventory_items_category ON inventory_items(category_id)');
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_inventory_items_timestamp
				AFTER UPDATE ON inventory_items
				FOR EACH ROW
				BEGIN
					UPDATE inventory_items SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);
			console.log('✓ inventory_items table created');
		} else {
			console.log('✓ inventory_items table already exists');
		}

		// Update audit_logs CHECK constraint to include inventory types
		const auditCheck = sqlite.exec(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);
		if (auditCheck.length > 0 && auditCheck[0].values.length > 0) {
			const createSql = auditCheck[0].values[0][0] as string;
			if (!createSql.includes("'inventory_category'")) {
				console.log('Updating audit_logs to support inventory resource types...');
				sqlite.run(`
					CREATE TABLE IF NOT EXISTS audit_logs_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
						resource_type TEXT NOT NULL CHECK(resource_type IN ('currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor', 'customer', 'time_entry', 'inventory_category', 'inventory_item')),
						resource_id TEXT NOT NULL,
						source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
						batch_id TEXT,
						batch_summary TEXT,
						old_data TEXT,
						new_data TEXT,
						timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
						description TEXT
					)
				`);
				sqlite.run('INSERT INTO audit_logs_new SELECT * FROM audit_logs');
				sqlite.run('DROP TABLE audit_logs');
				sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
				console.log('✓ audit_logs updated to support inventory resource types');
			}
		}
	} catch (error) {
		console.error('Failed to migrate inventory:', error);
		throw error;
	}
}

/**
 * Add consumption tracking: categoryType, quantityField, remaining columns, material_allocations table
 */
function migrateConsumption(): void {
	try {
		// Add category_type to inventory_categories
		const catCols = sqlite.exec('PRAGMA table_info(inventory_categories)');
		if (catCols.length > 0) {
			const cols = catCols[0].values.map((c: any) => c[1]);
			if (!cols.includes('category_type')) {
				sqlite.run("ALTER TABLE inventory_categories ADD COLUMN category_type TEXT NOT NULL DEFAULT 'other'");
				console.log('✓ Added category_type to inventory_categories');
			}
			if (!cols.includes('quantity_field')) {
				sqlite.run('ALTER TABLE inventory_categories ADD COLUMN quantity_field TEXT');
				console.log('✓ Added quantity_field to inventory_categories');
			}
		}

		// Add remaining columns to inventory_items
		const itemCols = sqlite.exec('PRAGMA table_info(inventory_items)');
		if (itemCols.length > 0) {
			const cols = itemCols[0].values.map((c: any) => c[1]);
			if (!cols.includes('remaining_quantity')) {
				sqlite.run('ALTER TABLE inventory_items ADD COLUMN remaining_quantity REAL');
				console.log('✓ Added remaining_quantity to inventory_items');
			}
			if (!cols.includes('remaining_value')) {
				sqlite.run('ALTER TABLE inventory_items ADD COLUMN remaining_value REAL');
				console.log('✓ Added remaining_value to inventory_items');
			}
		}

		// Create material_allocations table
		const allocCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='material_allocations'"
		);
		if (allocCheck.length === 0 || allocCheck[0].values.length === 0) {
			console.log('Creating material_allocations table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS material_allocations (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					raw_material_item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
					finished_good_item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
					quantity_used REAL NOT NULL,
					notes TEXT,
					created_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_allocations_raw_material ON material_allocations(raw_material_item_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_allocations_finished_good ON material_allocations(finished_good_item_id)');
			console.log('✓ material_allocations table created');
		} else {
			// Table exists — add allocation_date if missing
			const allocCols = sqlite.exec('PRAGMA table_info(material_allocations)');
			if (allocCols.length > 0) {
				const cols = allocCols[0].values.map((c: any) => c[1]);
				if (!cols.includes('allocation_date')) {
					sqlite.run('ALTER TABLE material_allocations ADD COLUMN allocation_date TEXT');
					console.log('✓ Added allocation_date to material_allocations');
				}
			}
			console.log('✓ material_allocations table already exists');
		}
	} catch (error) {
		console.error('Failed to migrate consumption tracking:', error);
		throw error;
	}
}

function migrateJournalEntryItemLink(): void {
	try {
		const cols = sqlite.exec('PRAGMA table_info(journal_entries)');
		if (cols.length > 0) {
			const colNames = cols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('inventory_item_id')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN inventory_item_id INTEGER');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_journal_entries_inventory_item ON journal_entries(inventory_item_id)');
				console.log('✓ Added inventory_item_id to journal_entries');
			}
			if (!colNames.includes('inventory_link_type')) {
				sqlite.run("ALTER TABLE journal_entries ADD COLUMN inventory_link_type TEXT");
				console.log('✓ Added inventory_link_type to journal_entries');
			}
			if (!colNames.includes('customer_id')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN customer_id INTEGER');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_journal_entries_customer ON journal_entries(customer_id)');
				console.log('✓ Added customer_id to journal_entries');
			}
		}
	} catch (error) {
		console.error('Failed to migrate journal entry item link:', error);
		throw error;
	}
}

function migrateInventoryItemQuantity(): void {
	try {
		const cols = sqlite.exec('PRAGMA table_info(inventory_items)');
		if (cols.length > 0) {
			const colNames = cols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('quantity')) {
				sqlite.run('ALTER TABLE inventory_items ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1');
				console.log('✓ Added quantity to inventory_items');
			}
			if (!colNames.includes('disposition_type')) {
				sqlite.run('ALTER TABLE inventory_items ADD COLUMN disposition_type TEXT');
				console.log('✓ Added disposition_type to inventory_items');
			}
		}
	} catch (error) {
		console.error('Failed to migrate inventory item quantity:', error);
		throw error;
	}
}

function migrateBookings(): void {
	try {
		// booking_platforms table
		const platCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='booking_platforms'"
		);
		if (platCheck.length === 0 || platCheck[0].values.length === 0) {
			console.log('Creating booking_platforms table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS booking_platforms (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL UNIQUE,
					sort_order INTEGER NOT NULL DEFAULT 0,
					platform_fee_rate REAL NOT NULL DEFAULT 0,
					withholds_taxes INTEGER NOT NULL DEFAULT 0,
					posting_debit_account_id INTEGER REFERENCES subledger_accounts(id) ON DELETE SET NULL,
					posting_credit_account_id INTEGER REFERENCES subledger_accounts(id) ON DELETE SET NULL,
					created_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_booking_platforms_name ON booking_platforms(name)');
			// Seed with common platforms
			sqlite.run(`INSERT OR IGNORE INTO booking_platforms (name, sort_order) VALUES ('Airbnb', 1), ('Vrbo', 2), ('Booking.com', 3), ('Direct', 4)`);
			console.log('✓ booking_platforms table created');
		} else {
			console.log('✓ booking_platforms table already exists');
			// Add new columns if missing
			const platCols = sqlite.exec('PRAGMA table_info(booking_platforms)');
			const platColInfo = platCols.length > 0 ? platCols[0].values : [];
			const hasPlatformFeeRate = platColInfo.some((c: any) => c[1] === 'platform_fee_rate');
			const hasWithholdsTaxes = platColInfo.some((c: any) => c[1] === 'withholds_taxes');
			if (!hasPlatformFeeRate) {
				sqlite.run('ALTER TABLE booking_platforms ADD COLUMN platform_fee_rate REAL NOT NULL DEFAULT 0');
				// Backfill from legacy global setting if present
				const legacy = sqlite.exec("SELECT value FROM app_settings WHERE key='booking_platform_fee_rate'");
				if (legacy.length > 0 && legacy[0].values.length > 0) {
					const legacyVal = parseFloat(String(legacy[0].values[0][0])) || 0;
					if (legacyVal > 0) {
						sqlite.run(`UPDATE booking_platforms SET platform_fee_rate = ${legacyVal}`);
					}
				}
				console.log('✓ Added platform_fee_rate to booking_platforms');
			}
			if (!hasWithholdsTaxes) {
				sqlite.run('ALTER TABLE booking_platforms ADD COLUMN withholds_taxes INTEGER NOT NULL DEFAULT 0');
				console.log('✓ Added withholds_taxes to booking_platforms');
			}
		}

		// bookings table
		const bookCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='bookings'"
		);
		if (bookCheck.length === 0 || bookCheck[0].values.length === 0) {
			console.log('Creating bookings table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS bookings (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
					platform_id INTEGER NOT NULL REFERENCES booking_platforms(id) ON DELETE RESTRICT,
					check_in_date TEXT NOT NULL,
					check_out_date TEXT NOT NULL,
					nights INTEGER NOT NULL DEFAULT 0,
					total_paid REAL NOT NULL DEFAULT 0,
					net_amount REAL NOT NULL DEFAULT 0,
					cleaning_fee REAL NOT NULL DEFAULT 0,
					sales_tax REAL NOT NULL DEFAULT 0,
					tourist_tax REAL NOT NULL DEFAULT 0,
					platform_fee REAL NOT NULL DEFAULT 0,
					rental_fee REAL NOT NULL DEFAULT 0,
					comment TEXT,
					added_date TEXT NOT NULL DEFAULT (date('now')),
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_bookings_customer ON bookings(customer_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_bookings_platform ON bookings(platform_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_bookings_check_in ON bookings(check_in_date)');
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_bookings_timestamp
				AFTER UPDATE ON bookings
				FOR EACH ROW
				BEGIN
					UPDATE bookings SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);
			console.log('✓ bookings table created');
		} else {
			console.log('✓ bookings table already exists');
		}

		// Ensure added_date column exists (when booking was recorded)
		const bookCols = sqlite.exec('PRAGMA table_info(bookings)');
		if (bookCols.length > 0) {
			const colNames = bookCols[0].values.map((c: any) => c[1] as string);
			if (!colNames.includes('added_date')) {
				sqlite.run(`ALTER TABLE bookings ADD COLUMN added_date TEXT`);
				// Backfill from system created_at timestamp
				sqlite.run(`
					UPDATE bookings
					SET added_date = COALESCE(date(created_at, 'unixepoch'), date('now'))
				`);
				console.log('✓ Added added_date to bookings');
			}
		}

		// Seed default booking config settings if not present
		const defaults: Record<string, string> = {
			bookings: 'true',
			booking_cleaning_fee: '0',
			booking_sales_tax_rate: '0',
			booking_tourist_tax_rate: '0'
		};
		for (const [key, value] of Object.entries(defaults)) {
			sqlite.run(`INSERT OR IGNORE INTO app_settings (key, value) VALUES ('${key}', '${value}')`);
		}
		console.log('✓ Booking settings seeded');
	} catch (error) {
		console.error('Failed to migrate bookings:', error);
		throw error;
	}
}

function migrateAttachmentsBookings(): void {
	try {
		const attachCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='attachments'"
		);
		if (attachCheck.length === 0 || attachCheck[0].values.length === 0) {
			// Table doesn't exist yet — create with new schema
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS attachments (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					journal_entry_id INTEGER REFERENCES journal_entries(id) ON DELETE CASCADE,
					booking_id INTEGER REFERENCES bookings(id) ON DELETE CASCADE,
					filename TEXT NOT NULL,
					stored_filename TEXT NOT NULL,
					mime_type TEXT NOT NULL,
					file_size INTEGER NOT NULL,
					uploaded_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_attachments_journal ON attachments(journal_entry_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_attachments_booking ON attachments(booking_id)');
			console.log('✓ attachments table created with booking support');
			return;
		}

		const cols = sqlite.exec('PRAGMA table_info(attachments)');
		const colInfo = cols.length > 0 ? cols[0].values : [];
		const hasBookingId = colInfo.some((c: any) => c[1] === 'booking_id');
		const journalCol = colInfo.find((c: any) => c[1] === 'journal_entry_id');
		const journalNotNull = journalCol ? journalCol[3] === 1 : false;

		if (!hasBookingId || journalNotNull) {
			console.log('Migrating attachments table to support bookings...');
			// Disable FKs while we copy — orphaned journal_entry_id values from old data
			// would otherwise fail the FK check on INSERT.
			sqlite.run('PRAGMA foreign_keys = OFF');
			try {
				sqlite.run(`
					CREATE TABLE attachments_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						journal_entry_id INTEGER REFERENCES journal_entries(id) ON DELETE CASCADE,
						booking_id INTEGER REFERENCES bookings(id) ON DELETE CASCADE,
						filename TEXT NOT NULL,
						stored_filename TEXT NOT NULL,
						mime_type TEXT NOT NULL,
						file_size INTEGER NOT NULL,
						uploaded_at INTEGER NOT NULL DEFAULT (unixepoch())
					)
				`);
				const bookingCol = hasBookingId ? 'booking_id' : 'NULL';
				// Replace orphaned journal_entry_id values with NULL so the new (FK-enforced) table is consistent
				sqlite.run(`
					INSERT INTO attachments_new (id, journal_entry_id, booking_id, filename, stored_filename, mime_type, file_size, uploaded_at)
					SELECT id,
					       CASE WHEN journal_entry_id IN (SELECT id FROM journal_entries) THEN journal_entry_id ELSE NULL END,
					       ${bookingCol},
					       filename, stored_filename, mime_type, file_size, uploaded_at
					FROM attachments
				`);
				sqlite.run('DROP TABLE attachments');
				sqlite.run('ALTER TABLE attachments_new RENAME TO attachments');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_attachments_journal ON attachments(journal_entry_id)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_attachments_booking ON attachments(booking_id)');
				console.log('✓ attachments table migrated to support bookings');
			} finally {
				sqlite.run('PRAGMA foreign_keys = ON');
			}
		}
	} catch (error) {
		console.error('Failed to migrate attachments for bookings:', error);
		throw error;
	}
}

function migrateAttachmentsInventoryItem(): void {
	try {
		const cols = sqlite.exec('PRAGMA table_info(attachments)');
		if (cols.length > 0) {
			const colNames = cols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('inventory_item_id')) {
				sqlite.run('ALTER TABLE attachments ADD COLUMN inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE CASCADE');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_attachments_inventory_item ON attachments(inventory_item_id)');
				console.log('✓ Added inventory_item_id to attachments');
			}
		}
	} catch (error) {
		console.error('Failed to migrate attachments for inventory items:', error);
		throw error;
	}
}

function migrateInvestments(): void {
	try {
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='investments'"
		);
		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating investments table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS investments (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL,
					symbol TEXT,
					category TEXT NOT NULL,
					unit TEXT,
					asset_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id) ON DELETE RESTRICT,
					current_price REAL NOT NULL DEFAULT 0,
					description TEXT,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_investments_name ON investments(name)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_investments_category ON investments(category)');
			sqlite.run(
				'CREATE INDEX IF NOT EXISTS idx_investments_asset_account ON investments(asset_account_id)'
			);
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_investments_timestamp
				AFTER UPDATE ON investments
				FOR EACH ROW
				BEGIN
					UPDATE investments SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);
			console.log('✓ investments table created');
		} else {
			console.log('✓ investments table already exists');
		}

		const jeCols = sqlite.exec('PRAGMA table_info(journal_entries)');
		if (jeCols.length > 0) {
			const colNames = jeCols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('investment_id')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN investment_id INTEGER');
				sqlite.run(
					'CREATE INDEX IF NOT EXISTS idx_journal_entries_investment ON journal_entries(investment_id)'
				);
				console.log('✓ Added investment_id to journal_entries');
			}
			if (!colNames.includes('investment_quantity')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN investment_quantity REAL');
				console.log('✓ Added investment_quantity to journal_entries');
			}
		}

		const auditCheck = sqlite.exec(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);
		if (auditCheck.length > 0 && auditCheck[0].values.length > 0) {
			const createSql = auditCheck[0].values[0][0] as string;
			if (!createSql.includes("'investment'")) {
				console.log('Updating audit_logs to support investment resource type...');
				const resourceTypes =
					"'currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor', 'customer', 'time_entry', 'inventory_category', 'inventory_item', 'fixed_asset', 'investment'";
				sqlite.run(`
					CREATE TABLE IF NOT EXISTS audit_logs_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
						resource_type TEXT NOT NULL CHECK(resource_type IN (${resourceTypes})),
						resource_id TEXT NOT NULL,
						source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
						batch_id TEXT,
						batch_summary TEXT,
						old_data TEXT,
						new_data TEXT,
						timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
						description TEXT
					)
				`);
				sqlite.run('INSERT INTO audit_logs_new SELECT * FROM audit_logs');
				sqlite.run('DROP TABLE audit_logs');
				sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
				sqlite.run(
					'CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)'
				);
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
				console.log('✓ audit_logs updated to support investment resource type');
			}
		}

		sqlite.run(`INSERT OR IGNORE INTO app_settings (key, value) VALUES ('investments', 'true')`);
	} catch (error) {
		console.error('Failed to migrate investments:', error);
		throw error;
	}
}

function migrateFixedAssets(): void {
	try {
		// Create fixed_assets table
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='fixed_assets'"
		);
		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating fixed_assets table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS fixed_assets (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					name TEXT NOT NULL,
					description TEXT,
					asset_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id) ON DELETE RESTRICT,
					expense_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id) ON DELETE RESTRICT,
					depreciation_method TEXT NOT NULL,
					convention TEXT NOT NULL,
					useful_life_months INTEGER NOT NULL,
					salvage_value REAL NOT NULL DEFAULT 0,
					activation_date TEXT,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_fixed_assets_name ON fixed_assets(name)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_fixed_assets_asset_account ON fixed_assets(asset_account_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_fixed_assets_expense_account ON fixed_assets(expense_account_id)');
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_fixed_assets_timestamp
				AFTER UPDATE ON fixed_assets
				FOR EACH ROW
				BEGIN
					UPDATE fixed_assets SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);
			console.log('✓ fixed_assets table created');
		} else {
			console.log('✓ fixed_assets table already exists');
		}

		// Add fixed_asset_id and is_depreciation columns to journal_entries
		const jeCols = sqlite.exec('PRAGMA table_info(journal_entries)');
		if (jeCols.length > 0) {
			const colNames = jeCols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('fixed_asset_id')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN fixed_asset_id INTEGER');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_journal_entries_fixed_asset ON journal_entries(fixed_asset_id)');
				console.log('✓ Added fixed_asset_id to journal_entries');
			}
			if (!colNames.includes('is_depreciation')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN is_depreciation INTEGER NOT NULL DEFAULT 0');
				console.log('✓ Added is_depreciation to journal_entries');
			}
		}

		// Update audit_logs CHECK constraint to include 'fixed_asset'
		const auditCheck = sqlite.exec(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
		);
		if (auditCheck.length > 0 && auditCheck[0].values.length > 0) {
			const createSql = auditCheck[0].values[0][0] as string;
			if (!createSql.includes("'fixed_asset'")) {
				console.log('Updating audit_logs to support fixed_asset resource type...');
				sqlite.run(`
					CREATE TABLE IF NOT EXISTS audit_logs_new (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
						resource_type TEXT NOT NULL CHECK(resource_type IN ('currency', 'gl_account', 'subledger_account', 'journal_entry', 'attachment', 'vendor', 'customer', 'time_entry', 'inventory_category', 'inventory_item', 'fixed_asset')),
						resource_id TEXT NOT NULL,
						source TEXT NOT NULL DEFAULT 'Web UI' CHECK(source IN ('Web UI', 'CSV Import', 'API')),
						batch_id TEXT,
						batch_summary TEXT,
						old_data TEXT,
						new_data TEXT,
						timestamp INTEGER NOT NULL DEFAULT (unixepoch()),
						description TEXT
					)
				`);
				sqlite.run('INSERT INTO audit_logs_new SELECT * FROM audit_logs');
				sqlite.run('DROP TABLE audit_logs');
				sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
				sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
				console.log('✓ audit_logs updated to support fixed_asset resource type');
			}
		}
	} catch (error) {
		console.error('Failed to migrate fixed assets:', error);
		throw error;
	}
}

function migrateAppSettings(): void {
	try {
		sqlite.run(`
			CREATE TABLE IF NOT EXISTS app_settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			)
		`);
		// Insert defaults if not present
		const defaults: Record<string, string> = {
			vendors: 'true',
			customers: 'true',
			inventory: 'true',
			timeTracking: 'true',
			fixedAssets: 'true',
			investments: 'true',
			financialYearStartMonth: '1'
		};
		for (const [key, value] of Object.entries(defaults)) {
			sqlite.run(`INSERT OR IGNORE INTO app_settings (key, value) VALUES ('${key}', '${value}')`);
		}
		console.log('✓ App settings table ready');
	} catch (error) {
		console.error('Failed to migrate app settings:', error);
		throw error;
	}
}

// Run integrity check on startup
if (!checkIntegrity()) {
	console.error('❌ Database integrity check failed!');
	process.exit(1);
} else {
	console.log('✓ Database integrity check passed');
}

// ========================================
// Database Triggers (run after migrations to ensure schema exists)
// ========================================
function setupTriggers() {
	sqlite.run(`
		CREATE TRIGGER IF NOT EXISTS prevent_same_account_debit_credit
		BEFORE INSERT ON journal_entries
		WHEN NEW.debit_account_id = NEW.credit_account_id
		BEGIN
			SELECT RAISE(ABORT, 'Debit and credit accounts must be different');
		END;
	`);

	sqlite.run(`DROP TRIGGER IF EXISTS ensure_positive_amount`);
	sqlite.run(`
		CREATE TRIGGER ensure_positive_amount
		BEFORE INSERT ON journal_entries
		WHEN NEW.amount <= 0 AND NEW.inventory_item_id IS NULL
		BEGIN
			SELECT RAISE(ABORT, 'Amount must be positive');
		END;
	`);

	sqlite.run(`DROP TRIGGER IF EXISTS prevent_same_account_debit_credit_update`);
	sqlite.run(`
		CREATE TRIGGER prevent_same_account_debit_credit_update
		BEFORE UPDATE ON journal_entries
		WHEN NEW.debit_account_id = NEW.credit_account_id
		BEGIN
			SELECT RAISE(ABORT, 'Debit and credit accounts must be different');
		END;
	`);

	sqlite.run(`DROP TRIGGER IF EXISTS ensure_positive_amount_update`);
	sqlite.run(`
		CREATE TRIGGER ensure_positive_amount_update
		BEFORE UPDATE ON journal_entries
		WHEN NEW.amount <= 0 AND NEW.inventory_item_id IS NULL
		BEGIN
			SELECT RAISE(ABORT, 'Amount must be positive');
		END;
	`);

	sqlite.run(`
		CREATE TRIGGER IF NOT EXISTS update_currencies_timestamp
		AFTER UPDATE ON currencies
		FOR EACH ROW
		BEGIN
			UPDATE currencies SET updated_at = unixepoch() WHERE code = NEW.code;
		END;
	`);

	sqlite.run(`
		CREATE TRIGGER IF NOT EXISTS update_gl_accounts_timestamp
		AFTER UPDATE ON gl_accounts
		FOR EACH ROW
		BEGIN
			UPDATE gl_accounts SET updated_at = unixepoch() WHERE id = NEW.id;
		END;
	`);

	sqlite.run(`
		CREATE TRIGGER IF NOT EXISTS update_subledger_accounts_timestamp
		AFTER UPDATE ON subledger_accounts
		FOR EACH ROW
		BEGIN
			UPDATE subledger_accounts SET updated_at = unixepoch() WHERE id = NEW.id;
		END;
	`);

	sqlite.run(`
		CREATE TRIGGER IF NOT EXISTS update_journal_entries_timestamp
		AFTER UPDATE ON journal_entries
		FOR EACH ROW
		BEGIN
			UPDATE journal_entries SET updated_at = unixepoch() WHERE id = NEW.id;
		END;
	`);
}

const AUDIT_RESOURCE_SQL = [
	'currency',
	'gl_account',
	'subledger_account',
	'journal_entry',
	'attachment',
	'vendor',
	'customer',
	'time_entry',
	'inventory_category',
	'inventory_item',
	'fixed_asset',
	'investment',
	'booking',
	'booking_platform',
	'budget',
	'app_settings',
	'financial_year',
	'material_allocation',
	'user',
	'api_token',
	'repeating_posting'
]
	.map((name) => `'${name}'`)
	.join(', ');

/**
 * Users, sessions, API tokens, and audit actor columns.
 * Safe to re-run on an existing production database.
 */
function migrateAuth(): void {
	sqlite.run(`
		CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			is_admin INTEGER NOT NULL DEFAULT 0,
			rights TEXT NOT NULL DEFAULT 'add_edit_delete' CHECK(rights IN ('add', 'add_edit', 'add_edit_delete')),
			is_active INTEGER NOT NULL DEFAULT 1,
			created_at INTEGER NOT NULL DEFAULT (unixepoch()),
			updated_at INTEGER NOT NULL DEFAULT (unixepoch())
		)
	`);
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)');

	sqlite.run(`
		CREATE TABLE IF NOT EXISTS sessions (
			token_hash TEXT PRIMARY KEY,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			expires_at INTEGER NOT NULL,
			created_at INTEGER NOT NULL DEFAULT (unixepoch())
		)
	`);
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)');

	sqlite.run(`
		CREATE TABLE IF NOT EXISTS api_tokens (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			token_prefix TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT (unixepoch()),
			last_used_at INTEGER,
			revoked_at INTEGER
		)
	`);
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash)');

	const tableCheck = sqlite.exec(
		"SELECT name FROM sqlite_master WHERE type='table' AND name='audit_logs'"
	);
	if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
		return;
	}

	const info = sqlite.exec('PRAGMA table_info(audit_logs)');
	const colNames = info.length > 0 ? info[0].values.map((c: unknown[]) => String(c[1])) : [];
	const createRows = sqlite.exec(
		"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
	);
	const createSql = createRows.length > 0 ? String(createRows[0].values[0][0]) : '';
	const needsActor = !colNames.includes('actor_user_id');
	const needsTypes = !createSql.includes("'booking'") || !createSql.includes("'api_token'");
	if (!needsActor && !needsTypes) {
		sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id)');
		console.log('✓ users, sessions, and audit actors ready');
		return;
	}

	console.log('Updating audit_logs for actors and additional resource types...');
	sqlite.run(`
		CREATE TABLE audit_logs_new (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
			resource_type TEXT NOT NULL CHECK(resource_type IN (${AUDIT_RESOURCE_SQL})),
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

	const newCols = [
		'id',
		'operation',
		'resource_type',
		'resource_id',
		'source',
		'batch_id',
		'batch_summary',
		'old_data',
		'new_data',
		'timestamp',
		'description',
		'actor_user_id',
		'actor_username'
	];
	const shared = newCols.filter((col) => colNames.includes(col));
	sqlite.run(
		`INSERT INTO audit_logs_new (${shared.join(', ')}) SELECT ${shared.join(', ')} FROM audit_logs`
	);
	sqlite.run('DROP TABLE audit_logs');
	sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id)');
	console.log('✓ audit_logs updated with actor columns and resource types');
	console.log('✓ users, sessions, and audit actors ready');
}

// Run migrations

function migrateCheckReference(): void {
	try {
		const cols = sqlite.exec('PRAGMA table_info(journal_entries)');
		if (cols.length > 0) {
			const colNames = cols[0].values.map((c: any) => c[1]);
			if (!colNames.includes('check_reference')) {
				sqlite.run('ALTER TABLE journal_entries ADD COLUMN check_reference TEXT');
				console.log('✓ Added check_reference to journal_entries');
			}
			sqlite.run(
				'CREATE INDEX IF NOT EXISTS idx_journal_entries_check_reference ON journal_entries(check_reference)'
			);
		}
	} catch (error) {
		console.error('Failed to migrate check_reference:', error);
		throw error;
	}
}

function migrateBudgets(): void {
	try {
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='budgets'"
		);
		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating budgets table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS budgets (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					subledger_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id),
					year INTEGER NOT NULL,
					amount REAL NOT NULL,
					created_at INTEGER NOT NULL DEFAULT (unixepoch()),
					updated_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_budgets_account ON budgets(subledger_account_id)');
			sqlite.run('CREATE INDEX IF NOT EXISTS idx_budgets_year ON budgets(year)');
			sqlite.run(`
				CREATE TRIGGER IF NOT EXISTS update_budgets_timestamp
				AFTER UPDATE ON budgets
				FOR EACH ROW
				BEGIN
					UPDATE budgets SET updated_at = unixepoch() WHERE id = NEW.id;
				END;
			`);
			console.log('✓ budgets table created successfully');
		} else {
			console.log('✓ budgets table already exists');
		}
	} catch (error) {
		console.error('Failed to migrate budgets:', error);
		throw error;
	}
}

function migrateClosedFinancialYears(): void {
	try {
		const tableCheck = sqlite.exec(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='closed_financial_years'"
		);
		if (tableCheck.length === 0 || tableCheck[0].values.length === 0) {
			console.log('Creating closed_financial_years table...');
			sqlite.run(`
				CREATE TABLE IF NOT EXISTS closed_financial_years (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					fy_year INTEGER NOT NULL UNIQUE,
					start_month INTEGER NOT NULL,
					net_income REAL NOT NULL,
					retained_earnings_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id),
					label TEXT NOT NULL,
					closed_at INTEGER NOT NULL DEFAULT (unixepoch())
				)
			`);
			sqlite.run(
				'CREATE INDEX IF NOT EXISTS idx_closed_fy_year ON closed_financial_years(fy_year)'
			);
			sqlite.run(
				'CREATE INDEX IF NOT EXISTS idx_closed_fy_re_account ON closed_financial_years(retained_earnings_account_id)'
			);
			console.log('✓ closed_financial_years table created successfully');
		} else {
			console.log('✓ closed_financial_years table already exists');
		}
	} catch (error) {
		console.error('Failed to migrate closed_financial_years:', error);
		throw error;
	}
}

function sqliteTableExists(name: string): boolean {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
	const rows = sqlite.exec(
		`SELECT name FROM sqlite_master WHERE type='table' AND name='${name}'`
	);
	return rows.length > 0 && rows[0].values.length > 0;
}

/** Known types plus any historical value already stored, so the CHECK rewrite cannot fail. */
function auditResourceCheckSql(): string {
	const known = new Set(
		AUDIT_RESOURCE_SQL.split(',')
			.map((part) => part.trim().replace(/^'/, '').replace(/'$/, ''))
			.filter(Boolean)
	);
	if (!sqliteTableExists('audit_logs')) return AUDIT_RESOURCE_SQL;
	const rows = sqlite.exec('SELECT DISTINCT resource_type FROM audit_logs');
	if (rows.length === 0) return AUDIT_RESOURCE_SQL;
	const extras: string[] = [];
	for (const row of rows[0].values) {
		const type = String(row[0] ?? '');
		if (!/^[a-z0-9_]+$/.test(type) || known.has(type)) continue;
		known.add(type);
		extras.push(`'${type}'`);
	}
	return extras.length > 0 ? `${AUDIT_RESOURCE_SQL}, ${extras.join(', ')}` : AUDIT_RESOURCE_SQL;
}

function rewriteAuditLogsForRepeatingPostings(): void {
	if (!sqliteTableExists('audit_logs') && sqliteTableExists('audit_logs_new')) {
		console.log('Recovering audit_logs from a previous migration...');
		sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
	}
	if (!sqliteTableExists('audit_logs')) return;

	const createRows = sqlite.exec(
		"SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'"
	);
	if (createRows.length === 0 || createRows[0].values.length === 0) return;
	const createSql = String(createRows[0].values[0][0]);
	if (createSql.includes("'repeating_posting'")) return;

	console.log('Updating audit_logs for repeating_posting...');
	if (sqliteTableExists('audit_logs_new')) {
		sqlite.run('DROP TABLE audit_logs_new');
	}
	const info = sqlite.exec('PRAGMA table_info(audit_logs)');
	const colNames = info.length > 0 ? info[0].values.map((c: unknown[]) => String(c[1])) : [];
	sqlite.run(`
		CREATE TABLE audit_logs_new (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			operation TEXT NOT NULL CHECK(operation IN ('CREATE', 'UPDATE', 'DELETE')),
			resource_type TEXT NOT NULL CHECK(resource_type IN (${auditResourceCheckSql()})),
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
	const newCols = [
		'id', 'operation', 'resource_type', 'resource_id', 'source', 'batch_id', 'batch_summary',
		'old_data', 'new_data', 'timestamp', 'description', 'actor_user_id', 'actor_username'
	];
	const shared = newCols.filter((col) => colNames.includes(col));
	sqlite.run(`INSERT INTO audit_logs_new (${shared.join(', ')}) SELECT ${shared.join(', ')} FROM audit_logs`);
	sqlite.run('DROP TABLE audit_logs');
	sqlite.run('ALTER TABLE audit_logs_new RENAME TO audit_logs');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_operation ON audit_logs(operation)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_source ON audit_logs(source)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_batch ON audit_logs(batch_id)');
	sqlite.run('CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id)');
}

function migrateRepeatingPostings(): void {
	const required = ['currencies', 'subledger_accounts', 'vendors', 'customers'];
	const missing = required.filter((name) => !sqliteTableExists(name));
	if (missing.length > 0) {
		throw new Error(
			`Cannot create repeating postings; missing tables: ${missing.join(', ')}. Start the API again after the earlier migrations have run.`
		);
	}

	sqlite.run('BEGIN');
	try {
		sqlite.run(`
			CREATE TABLE IF NOT EXISTS repeating_postings (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				created_at INTEGER NOT NULL DEFAULT (unixepoch()),
				updated_at INTEGER NOT NULL DEFAULT (unixepoch())
			)
		`);
		sqlite.run(`
			CREATE TABLE IF NOT EXISTS repeating_posting_lines (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				template_id INTEGER NOT NULL REFERENCES repeating_postings(id) ON DELETE CASCADE,
				sort_order INTEGER NOT NULL DEFAULT 0,
				amount INTEGER NOT NULL,
				currency_code TEXT NOT NULL REFERENCES currencies(code),
				debit_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id),
				credit_account_id INTEGER NOT NULL REFERENCES subledger_accounts(id),
				description TEXT NOT NULL,
				category TEXT,
				comment TEXT,
				check_reference TEXT,
				vendor_id INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
				customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
				inventory_item_id INTEGER,
				inventory_link_type TEXT,
				fixed_asset_id INTEGER,
				investment_id INTEGER,
				investment_quantity REAL
			)
		`);
		sqlite.run('CREATE INDEX IF NOT EXISTS idx_repeating_lines_template ON repeating_posting_lines(template_id)');
		rewriteAuditLogsForRepeatingPostings();
		sqlite.run('COMMIT');
	} catch (error) {
		try {
			sqlite.run('ROLLBACK');
		} catch {
			/* already rolled back */
		}
		console.error('Failed to migrate repeating postings:', error);
		throw error;
	}

	if (!sqliteTableExists('repeating_postings') || !sqliteTableExists('repeating_posting_lines')) {
		throw new Error('Repeating postings migration did not create its tables');
	}
	console.log('✓ Repeating postings ready');
}

function tableColumnNames(table: string): string[] {
	const cols = sqlite.exec(`PRAGMA table_info(${table})`);
	if (cols.length === 0) return [];
	return cols[0].values.map((col: unknown[]) => String(col[1]));
}

/**
 * Account defaults for booking journal lines, and the link from a journal
 * entry back to the booking it was posted from.
 * New columns are nullable so existing bookings, platforms, and journal rows
 * keep working until the owner fills the accounts in.
 */
function migrateBookingPostings(): void {
	try {
		if (sqliteTableExists('booking_platforms')) {
			const cols = tableColumnNames('booking_platforms');
			if (!cols.includes('posting_debit_account_id')) {
				sqlite.run(
					'ALTER TABLE booking_platforms ADD COLUMN posting_debit_account_id INTEGER REFERENCES subledger_accounts(id) ON DELETE SET NULL'
				);
				console.log('✓ Added posting_debit_account_id to booking_platforms');
			}
			if (!cols.includes('posting_credit_account_id')) {
				sqlite.run(
					'ALTER TABLE booking_platforms ADD COLUMN posting_credit_account_id INTEGER REFERENCES subledger_accounts(id) ON DELETE SET NULL'
				);
				console.log('✓ Added posting_credit_account_id to booking_platforms');
			}
		}

		if (sqliteTableExists('journal_entries') && sqliteTableExists('bookings')) {
			const cols = tableColumnNames('journal_entries');
			if (!cols.includes('booking_id')) {
				sqlite.run(
					'ALTER TABLE journal_entries ADD COLUMN booking_id INTEGER REFERENCES bookings(id) ON DELETE RESTRICT'
				);
				console.log('✓ Added booking_id to journal_entries');
			}
			sqlite.run(
				'CREATE INDEX IF NOT EXISTS idx_journal_entries_booking ON journal_entries(booking_id)'
			);
		}
		console.log('✓ Booking posting accounts ready');
	} catch (error) {
		console.error('Failed to migrate booking postings:', error);
		throw error;
	}
}

const baseTable = sqlite.exec(
	"SELECT name FROM sqlite_master WHERE type='table' AND name='journal_entries'"
);
if (baseTable.length === 0 || baseTable[0].values.length === 0) {
	console.log('Applying base Drizzle migrations...');
	runDrizzleMigrations(db, { migrationsFolder: resolve(process.cwd(), 'src/server/db/migrations') });
	console.log('✓ Base schema ready');
}

migrateAuditLogs();
migrateVendors();
migrateTimeEntries();
migrateCustomers();
migrateInventory();
migrateConsumption();
migrateJournalEntryItemLink();
migrateInventoryItemQuantity();
migrateAppSettings();
migrateBookings();
migrateAttachmentsBookings();
migrateAttachmentsInventoryItem();
migrateFixedAssets();
migrateInvestments();
migrateBudgets();
migrateCheckReference();
migrateClosedFinancialYears();
migrateAuth();
migrateRepeatingPostings();
migrateBookingPostings();

try {
	migrateMoneyUnits(sqlite, DATABASE_PATH);
} catch (error) {
	console.error('❌ Money migration failed. The database file was restored if it had been modified.');
	console.error(error);
	process.exit(1);
}

setupTriggers();

await saveDatabase();
console.log('✓ Startup migrations saved');

export { sqlite };
export default db;
