import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
	acquireDatabaseLock,
	atomicWriteDatabase,
	atomicWriteDatabaseSync,
	databaseSnapshotHash,
	databaseTempPath,
	readLockPid,
	releaseDatabaseLock,
	writeWithOneRetry
} from '../src/server/db/db-file.ts';
import {
	assertSafeMountPoint,
	findMount,
	instanceToken,
	isExpectedCifsSource,
	resolveNasFolder,
	resolveNasMountPoint,
	unmountMountPoint
} from '../src/server/services/nas-mount.ts';

function tempDir(name: string): string {
	return mkdtempSync(join(tmpdir(), name));
}

test('database snapshot hash matches identical bytes only', () => {
	const first = databaseSnapshotHash(Buffer.from('same-bytes'));
	assert.equal(databaseSnapshotHash(Buffer.from('same-bytes')), first);
	assert.notEqual(databaseSnapshotHash(Buffer.from('other-bytes')), first);
});

test('database temp names differ for every write', () => {
	const first = databaseTempPath('/tmp/accounting.db');
	const second = databaseTempPath('/tmp/accounting.db');
	assert.notEqual(first, second);
	assert.match(first, /^\/tmp\/accounting\.db\.\d+\.\d+\.[0-9a-f]+\.tmp$/);
	assert.equal(first.endsWith('.tmp'), true);
});

test('atomic write replaces the file, sets mode 0600, and leaves no temp file', async () => {
	const dir = tempDir('acct-atomic-');
	const target = join(dir, 'accounting.db');
	await atomicWriteDatabase(target, Buffer.from('first-version'));
	await atomicWriteDatabase(target, Buffer.from('second-version'));
	assert.equal(readFileSync(target, 'utf8'), 'second-version');
	assert.equal(statSync(target).mode & 0o777, 0o600);
	assert.equal(
		readdirSync(dir).some((name) => name.endsWith('.tmp')),
		false
	);
});

test('a failed replace removes the temp file', async () => {
	const dir = tempDir('acct-atomic-fail-');
	const target = join(dir, 'accounting.db');
	mkdirSync(target);
	await assert.rejects(() => atomicWriteDatabase(target, Buffer.from('will-not-land')));
	assert.equal(
		readdirSync(dir).some((name) => name.includes('.tmp')),
		false
	);
	atomicWriteDatabaseSync(join(dir, 'sync.db'), Buffer.from('sync-bytes'));
	assert.equal(readFileSync(join(dir, 'sync.db'), 'utf8'), 'sync-bytes');
});

test('parallel writes do not share a temp file', async () => {
	const dir = tempDir('acct-atomic-parallel-');
	const target = join(dir, 'accounting.db');
	const left = Buffer.from('left-left-left');
	const right = Buffer.from('right-right-right');
	await Promise.all([atomicWriteDatabase(target, left), atomicWriteDatabase(target, right)]);
	const body = readFileSync(target);
	assert.ok(body.equals(left) || body.equals(right));
	assert.equal(
		readdirSync(dir).filter((name) => name.endsWith('.tmp')).length,
		0
	);
});

test('a stale lock is replaced and a live lock names the holding pid', async () => {
	const dir = tempDir('acct-lock-');
	const databasePath = join(dir, 'accounting.db');
	const lockPath = `${databasePath}.lock`;
	writeFileSync(lockPath, '2147483646\n');
	acquireDatabaseLock(databasePath);
	try {
		assert.equal(readLockPid(lockPath), process.pid);
		assert.doesNotThrow(() => acquireDatabaseLock(databasePath));
	} finally {
		releaseDatabaseLock(databasePath);
	}
	assert.equal(readdirSync(dir).includes('accounting.db.lock'), false);

	const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	try {
		await new Promise<void>((resolve, reject) => {
			child.once('error', reject);
			child.once('spawn', () => resolve());
		});
		assert.ok(child.pid);
		writeFileSync(lockPath, `${child.pid}\n`);
		assert.throws(() => acquireDatabaseLock(databasePath), new RegExp(`process ${child.pid}`));
	} finally {
		if (child.pid) {
			child.kill('SIGKILL');
			await new Promise<void>((resolve) => child.once('exit', () => resolve()));
		}
	}

	acquireDatabaseLock(databasePath);
	try {
		assert.equal(readLockPid(lockPath), process.pid);
	} finally {
		releaseDatabaseLock(databasePath);
	}
	assert.equal(
		readdirSync(dir).includes('accounting.db.lock'),
		false
	);
});

test('file write is retried once and reports a second failure', async () => {
	let attempts = 0;
	const recovered = await writeWithOneRetry(async () => {
		attempts += 1;
		if (attempts === 1) throw new Error('ENOENT: no such file or directory');
	});
	assert.deepEqual(recovered, { ok: true, retried: true });
	assert.equal(attempts, 2);

	const messages: string[] = [];
	const failed = await writeWithOneRetry(
		async () => {
			throw new Error('disk full');
		},
		(error) => messages.push(error instanceof Error ? error.message : String(error))
	);
	assert.equal(failed.ok, false);
	if (!failed.ok) {
		assert.match((failed.firstError as Error).message, /disk full/);
		assert.match((failed.retryError as Error).message, /disk full/);
	}
	assert.deepEqual(messages, ['disk full']);
});

test('each install gets its own mount point and NAS folder', () => {
	const copies = [
		'/home/luhn/accounting',
		'/home/luhn/KofC/accounting',
		'/home/luhn/VillaLuhna_Accounting/accounting'
	];
	const mounts = copies.map((cwd) => resolveNasMountPoint({}, cwd));
	const folders = copies.map((cwd) => resolveNasFolder({}, cwd));
	assert.equal(new Set(mounts).size, copies.length);
	assert.equal(new Set(folders).size, copies.length);
	assert.deepEqual(mounts, [
		'/mnt/nas_backup-luhn-accounting',
		'/mnt/nas_backup-KofC-accounting',
		'/mnt/nas_backup-VillaLuhna_Accounting-accounting'
	]);
	assert.equal(mounts.some((mount) => mount === '/mnt/nas_backup'), false);

	const named = resolveNasMountPoint({ PM2_BACKEND_NAME: 'kofc-backend' }, copies[1]);
	assert.equal(named, '/mnt/nas_backup-kofc-backend');
	assert.equal(
		resolveNasFolder({ PM2_BACKEND_NAME: 'kofc-backend' }, copies[1]),
		'accounting-backups-kofc-backend'
	);
	assert.equal(
		resolveNasMountPoint({ BACKUP_NAS_MOUNT_POINT: '/mnt/custom-kofc' }, copies[1]),
		'/mnt/custom-kofc'
	);
	assert.equal(
		resolveNasFolder({ BACKUP_NAS_FOLDER: 'Finanzen/KofC', PM2_BACKEND_NAME: 'kofc-backend' }, copies[1]),
		'Finanzen/KofC'
	);
	assert.equal(
		instanceToken({ PM2_HOME: '/home/luhn/.pm2', name: 'villa-backend' }, copies[2]),
		'villa-backend'
	);
	assert.equal(instanceToken({ name: 'villa-backend' }, copies[2]), 'VillaLuhna_Accounting-accounting');
});

test('mount table matches the whole mount point', () => {
	const table = [
		'//192.168.1.30/backup /mnt/nas_backup cifs rw 0 0',
		'//192.168.1.30/backup /mnt/nas_backup-kofc-backend cifs rw 0 0',
		'tmpfs /mnt/nas_backup-other\\040name tmpfs rw 0 0',
		'//192.168.1.30/backup on /Volumes/nas (smbfs, nodev)'
	].join('\n');
	assert.equal(findMount(table, '/mnt/nas_backup')?.source, '//192.168.1.30/backup');
	assert.equal(findMount(table, '/mnt/nas_backup-kofc-backend')?.mountPoint, '/mnt/nas_backup-kofc-backend');
	assert.equal(findMount(table, '/mnt/nas_backup-other name')?.source, 'tmpfs');
	assert.equal(findMount(table, '/Volumes/nas')?.source, '//192.168.1.30/backup');
	assert.equal(findMount(table, '/mnt/nas_backup-kofc'), null);
	assert.equal(isExpectedCifsSource('//192.168.1.30/Documents/', '192.168.1.30', 'Documents'), true);
	assert.equal(isExpectedCifsSource('//192.168.1.30/other', '192.168.1.30', 'Documents'), false);
	assert.throws(() => assertSafeMountPoint('nas_backup'));
	assert.throws(() => assertSafeMountPoint('/mnt/../etc'));
	assert.doesNotThrow(() => assertSafeMountPoint('/mnt/nas_backup-kofc-backend'));
});

test('unmount retries once and then uses a lazy unmount', async () => {
	const calls: string[][] = [];
	let remainingFailures = 2;
	await unmountMountPoint('/mnt/nas_backup-kofc-backend', async (_command, args) => {
		calls.push(args);
		if (remainingFailures > 0) {
			remainingFailures -= 1;
			throw new Error('umount: /mnt/nas_backup-kofc-backend: target is busy');
		}
	});
	assert.deepEqual(calls, [
		['umount', '/mnt/nas_backup-kofc-backend'],
		['umount', '/mnt/nas_backup-kofc-backend'],
		['umount', '-l', '/mnt/nas_backup-kofc-backend']
	]);

	await assert.rejects(
		unmountMountPoint('/mnt/nas_backup-villa', async () => {
			throw new Error('still busy');
		}),
		/still busy/
	);
});

test('backup status reports the mount point for this copy', async () => {
	const dir = tempDir('acct-backup-status-');
	process.env.NODE_ENV = 'test';
	process.env.DATABASE_PATH = join(dir, 'test.db');
	process.env.ATTACHMENTS_PATH = join(dir, 'attachments');
	process.env.BACKUP_ENABLED = 'false';
	process.env.PM2_BACKEND_NAME = 'acct-test-backend';
	process.env.BACKUP_NAS_MOUNT_POINT = '/mnt/nas_backup-acct-test-backend';
	process.env.BACKUP_NAS_FOLDER = 'Pi_Backup/acct-test';

	const { buildServer } = await import('../src/server/index.ts');
	const app = await buildServer();
	try {
		const boot = await app.inject({
			method: 'POST',
			url: '/api/auth/bootstrap',
			payload: { username: 'florian', password: 'correct-horse' }
		});
		assert.equal(boot.statusCode, 201, boot.body);
		const raw = boot.headers['set-cookie'];
		const cookieHeader = Array.isArray(raw) ? raw[0] : raw;
		assert.ok(cookieHeader);
		const status = await app.inject({
			method: 'GET',
			url: '/api/backup/status',
			headers: { cookie: cookieHeader.split(';')[0] }
		});
		assert.equal(status.statusCode, 200, status.body);
		const body = status.json();
		assert.equal(body.config.nasMountPoint, '/mnt/nas_backup-acct-test-backend');
		assert.equal(body.config.nasFolder, 'Pi_Backup/acct-test');
	} finally {
		await app.close();
	}
});
