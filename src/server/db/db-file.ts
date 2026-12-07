import { createHash, randomBytes } from 'crypto';
import {
	chmodSync,
	closeSync,
	constants,
	fchmodSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync
} from 'fs';
import { chmod, open, rename, unlink } from 'fs/promises';

const heldLocks = new Set<string>();

/** Identity of one exported database image. Equal hashes mean the same bytes. */
export function databaseSnapshotHash(data: Uint8Array): string {
	return createHash('sha256').update(data).digest('hex');
}

export function databaseLockPath(databasePath: string): string {
	return `${databasePath}.lock`;
}

/** A second write must not reuse this name. Another process can rename a fixed `*.tmp` away. */
export function databaseTempPath(databasePath: string): string {
	const random = randomBytes(6).toString('hex');
	return `${databasePath}.${process.pid}.${Date.now()}.${random}.tmp`;
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

export function readLockPid(lockPath: string): number | null {
	try {
		const text = readFileSync(lockPath, 'utf8').trim();
		if (!text) return null;
		const pid = Number(text.split(/\s+/)[0]);
		if (!Number.isInteger(pid) || pid <= 0) return null;
		return pid;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		return null;
	}
}

function lockBusyError(databasePath: string, lockPath: string, holder: number): Error {
	return new Error(
		`Refusing to start: database ${databasePath} is already open by process ${holder} (lock file ${lockPath}). Stop that process before starting another copy of this instance.`
	);
}

/**
 * Exclusive lock next to the database file. The file contains this process id.
 * A lock whose pid is not alive is stale and is replaced. The same process may
 * acquire the lock again. Call releaseDatabaseLock() on shutdown.
 */
export function acquireDatabaseLock(databasePath: string): void {
	const lockPath = databaseLockPath(databasePath);
	if (heldLocks.has(lockPath)) return;

	for (let attempt = 0; attempt < 5; attempt++) {
		let fd: number | null = null;
		try {
			fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
			fchmodSync(fd, 0o600);
			writeSync(fd, `${process.pid}\n`);
			fsyncSync(fd);
			closeSync(fd);
			fd = null;
			heldLocks.add(lockPath);
			return;
		} catch (error) {
			if (fd != null) {
				try {
					closeSync(fd);
				} catch {
					/* already closed */
				}
			}
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

			const holder = readLockPid(lockPath);
			if (holder === process.pid) {
				heldLocks.add(lockPath);
				return;
			}
			if (holder != null && isPidAlive(holder)) {
				throw lockBusyError(databasePath, lockPath, holder);
			}
			try {
				unlinkSync(lockPath);
			} catch (unlinkError) {
				if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
					/* another starter removed it; retry the exclusive create */
				}
			}
		}
	}

	const holder = readLockPid(lockPath);
	if (holder != null && isPidAlive(holder) && holder !== process.pid) {
		throw lockBusyError(databasePath, lockPath, holder);
	}
	throw new Error(`Refusing to start: could not acquire lock file ${lockPath}.`);
}

/** Remove the lock file when this process still owns it. Safe to call more than once. */
export function releaseDatabaseLock(databasePath?: string): void {
	const paths = databasePath ? [databaseLockPath(databasePath)] : [...heldLocks];
	for (const lockPath of paths) {
		if (!heldLocks.has(lockPath) && databasePath == null) continue;
		try {
			const holder = readLockPid(lockPath);
			if (holder === process.pid) unlinkSync(lockPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				/* exit path: the process is going away either way */
			}
		} finally {
			heldLocks.delete(lockPath);
		}
	}
}

function writeAllSync(fd: number, data: Buffer): void {
	let offset = 0;
	while (offset < data.length) {
		const written = writeSync(fd, data, offset, data.length - offset, offset);
		if (written <= 0) {
			throw new Error('Database temp file write made no progress');
		}
		offset += written;
	}
}

/**
 * Replace databasePath by writing a unique temp file in the same directory,
 * fsyncing that write handle, then renaming. The temp file is removed if the
 * write or rename fails.
 */
export function atomicWriteDatabaseSync(databasePath: string, data: Uint8Array): void {
	const tmp = databaseTempPath(databasePath);
	const buffer = Buffer.from(data);
	let fd: number | null = null;
	try {
		fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
		fchmodSync(fd, 0o600);
		writeAllSync(fd, buffer);
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		renameSync(tmp, databasePath);
		chmodSync(databasePath, 0o600);
	} catch (error) {
		if (fd != null) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
		try {
			unlinkSync(tmp);
		} catch {
			/* temp was already renamed or never created */
		}
		throw error;
	}
}

export async function atomicWriteDatabase(databasePath: string, data: Uint8Array): Promise<void> {
	const tmp = databaseTempPath(databasePath);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(tmp, 'wx', 0o600);
		await handle.chmod(0o600);
		await handle.writeFile(data);
		await handle.sync();
		await handle.close();
		handle = null;
		await rename(tmp, databasePath);
		await chmod(databasePath, 0o600);
	} catch (error) {
		if (handle) {
			await handle.close().catch(() => {});
		}
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

export type WriteRetryResult =
	| { ok: true; retried: boolean }
	| { ok: false; firstError: unknown; retryError: unknown };

/** Run a file write once, and exactly once more if it throws. */
export async function writeWithOneRetry(
	write: () => Promise<void>,
	onRetry?: (error: unknown) => void
): Promise<WriteRetryResult> {
	try {
		await write();
		return { ok: true, retried: false };
	} catch (firstError) {
		onRetry?.(firstError);
		try {
			await write();
			return { ok: true, retried: true };
		} catch (retryError) {
			return { ok: false, firstError, retryError };
		}
	}
}
