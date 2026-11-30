import { CONFIG } from '../config.js';
import { saveDatabase } from '../db/connection.js';
import { mkdir, readdir, stat, rm, copyFile, readFile, writeFile, unlink, chmod } from 'fs/promises';
import { join, basename } from 'path';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import {
	assertSafeMountPoint,
	findMount,
	isExpectedCifsSource,
	sanitizeCifsComponent,
	unmountMountPoint
} from './nas-mount.js';

const execAsync = promisify(exec);

function run(command: string, args: string[], cwd = process.cwd()): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			args,
			{ cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) {
					const detail = stderr ? `${error.message}\n${stderr}` : error.message;
					reject(new Error(detail));
					return;
				}
				resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
			}
		);
	});
}

async function readMountTable(): Promise<string> {
	if (existsSync('/proc/mounts')) {
		return readFile('/proc/mounts', 'utf8');
	}
	try {
		const { stdout } = await run('mount', []);
		return stdout;
	} catch {
		return '';
	}
}

/** Folder segments stay under the mount. `..` cannot point the copy at another instance's files. */
function relativeNasFolder(folder: string): string {
	const parts = folder.split(/[\\/]+/).filter((part) => part && part !== '.' && part !== '..');
	if (parts.length === 0) {
		throw new Error('BACKUP_NAS_FOLDER is empty.');
	}
	return parts.join('/');
}

interface BackupResult {
	success: boolean;
	timestamp: Date;
	localPath?: string;
	nasPath?: string;
	error?: string;
	size?: number;
}

/**
 * Format date as YYYY-MM-DD_HH-mm-ss for backup filenames
 */
function formatBackupTimestamp(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	const hours = String(date.getHours()).padStart(2, '0');
	const minutes = String(date.getMinutes()).padStart(2, '0');
	const seconds = String(date.getSeconds()).padStart(2, '0');
	return `${year}-${month}-${day}_${hours}-${minutes}-${seconds}`;
}

/**
 * Get the size of a file or directory in bytes
 */
async function getSize(path: string): Promise<number> {
	const stats = await stat(path);
	if (stats.isFile()) {
		return stats.size;
	}

	// For directories, sum all files recursively
	let totalSize = 0;
	const files = await readdir(path, { withFileTypes: true });

	for (const file of files) {
		const filePath = join(path, file.name);
		if (file.isDirectory()) {
			totalSize += await getSize(filePath);
		} else {
			const fileStats = await stat(filePath);
			totalSize += fileStats.size;
		}
	}

	return totalSize;
}

/**
 * Copy directory recursively
 */
async function copyDirectory(src: string, dest: string): Promise<void> {
	await mkdir(dest, { recursive: true });
	const files = await readdir(src, { withFileTypes: true });

	for (const file of files) {
		const srcPath = join(src, file.name);
		const destPath = join(dest, file.name);

		if (file.isDirectory()) {
			await copyDirectory(srcPath, destPath);
		} else {
			await copyFile(srcPath, destPath);
		}
	}
}

/**
 * Create local backup of database and attachments
 */
async function createLocalBackup(): Promise<{ path: string; size: number }> {
	// Flush committed pages before copying. Serialized with other writers, so the
	// copy is a complete file rather than a snapshot from the middle of a save.
	await saveDatabase();

	const timestamp = formatBackupTimestamp(new Date());
	const backupDir = join(process.cwd(), CONFIG.BACKUP_LOCAL_DIR, timestamp);

	// Create backup directory
	await mkdir(backupDir, { recursive: true });

	// Copy database file
	const dbSource = join(process.cwd(), CONFIG.DATABASE_PATH);
	const dbDest = join(backupDir, basename(CONFIG.DATABASE_PATH));

	if (existsSync(dbSource)) {
		await copyFile(dbSource, dbDest);
		console.log(`✓ Database backed up: ${dbDest}`);
	} else {
		console.warn(`⚠ Database not found at: ${dbSource}`);
	}

	// Copy attachments directory
	const attachmentsSource = join(process.cwd(), CONFIG.ATTACHMENTS_PATH);
	const attachmentsDest = join(backupDir, 'attachments');

	if (existsSync(attachmentsSource)) {
		await copyDirectory(attachmentsSource, attachmentsDest);
		console.log(`✓ Attachments backed up: ${attachmentsDest}`);
	} else {
		console.log(`ℹ No attachments directory found at: ${attachmentsSource}`);
	}

	// Calculate total backup size
	const size = await getSize(backupDir);

	return { path: backupDir, size };
}

/**
 * Transfer backup to Synology NAS using SMB/CIFS
 */
async function transferToNAS(localPath: string): Promise<string> {
	if (!CONFIG.BACKUP_NAS_USERNAME || !CONFIG.BACKUP_NAS_PASSWORD) {
		throw new Error('NAS credentials not configured. Set BACKUP_NAS_USERNAME and BACKUP_NAS_PASSWORD in .env file.');
	}

	const backupName = basename(localPath);
	const nasPath = `//${CONFIG.BACKUP_NAS_HOST}/${CONFIG.BACKUP_NAS_SHARE}/${CONFIG.BACKUP_NAS_FOLDER}/${backupName}`;

	// Detect platform and use appropriate commands
	const platform = process.platform;

	if (platform === 'win32') {
		// Windows: Use net use and xcopy
		const driveLetter = 'Z:';
		const uncPath = `\\\\${CONFIG.BACKUP_NAS_HOST}\\${CONFIG.BACKUP_NAS_SHARE}`;

		try {
			// Map network drive
			await execAsync(`net use ${driveLetter} "${uncPath}" /user:${CONFIG.BACKUP_NAS_USERNAME} "${CONFIG.BACKUP_NAS_PASSWORD}"`);

			// Create destination folder
			const destFolder = `${driveLetter}\\${CONFIG.BACKUP_NAS_FOLDER}`;
			await execAsync(`if not exist "${destFolder}" mkdir "${destFolder}"`);

			// Copy backup
			const destPath = `${destFolder}\\${backupName}`;
			await execAsync(`xcopy "${localPath}" "${destPath}" /E /I /Y`);

			// Disconnect network drive
			await execAsync(`net use ${driveLetter} /delete`);

			console.log(`✓ Backup transferred to NAS: ${nasPath}`);
			return nasPath;
		} catch (error) {
			// Try to cleanup drive mapping
			try {
				await execAsync(`net use ${driveLetter} /delete`);
			} catch {}
			throw error;
		}
	} else {
		const mountPoint = CONFIG.BACKUP_NAS_MOUNT_POINT;
		assertSafeMountPoint(mountPoint);
		const host = sanitizeCifsComponent(CONFIG.BACKUP_NAS_HOST);
		const share = sanitizeCifsComponent(CONFIG.BACKUP_NAS_SHARE);
		if (!host || !share) {
			throw new Error('BACKUP_NAS_HOST and BACKUP_NAS_SHARE must contain letters, numbers, dots, or dashes.');
		}
		const folder = relativeNasFolder(CONFIG.BACKUP_NAS_FOLDER);
		const reportedPath = `//${host}/${share}/${folder}/${backupName}`;
		const credPath = `/tmp/accounting-cifs-${process.pid}-${Date.now()}.credentials`;
		let transferError: unknown;

		const unmountIfPresent = async () => {
			const current = findMount(await readMountTable(), mountPoint);
			if (!current) return;
			await unmountMountPoint(mountPoint, async (command, args) => {
				await run(command, args);
			});
		};

		try {
			console.log(`NAS mount point for this instance: ${mountPoint}`);
			await run('sudo', ['mkdir', '-p', mountPoint]);

			const existing = findMount(await readMountTable(), mountPoint);
			if (existing) {
				console.log(
					`Mount point ${mountPoint} is already mounted from ${existing.source}. Unmounting it before a fresh mount.`
				);
				try {
					await unmountIfPresent();
				} catch (error) {
					const still = findMount(await readMountTable(), mountPoint);
					const detail = error instanceof Error ? error.message : String(error);
					if (still && isExpectedCifsSource(still.source, host, share)) {
						console.error(
							`Could not unmount ${mountPoint} (${detail}). Reusing the existing mount of //${host}/${share}.`
						);
					} else {
						throw new Error(
							`Mount point ${mountPoint} is mounted from ${still?.source ?? 'unknown'} and could not be unmounted (${detail}).`
						);
					}
				}
			}

			if (!findMount(await readMountTable(), mountPoint)) {
				const { stdout: uidOutput } = await run('id', ['-u']);
				const { stdout: gidOutput } = await run('id', ['-g']);
				const uid = uidOutput.trim();
				const gid = gidOutput.trim();
				await writeFile(
					credPath,
					`username=${CONFIG.BACKUP_NAS_USERNAME}\npassword=${CONFIG.BACKUP_NAS_PASSWORD}\n`,
					{ mode: 0o600 }
				);
				await chmod(credPath, 0o600);
				try {
					await run('sudo', [
						'mount',
						'-t',
						'cifs',
						`//${host}/${share}`,
						mountPoint,
						'-o',
						`credentials=${credPath},uid=${uid},gid=${gid},file_mode=0660,dir_mode=0770,forceuid,forcegid`
					]);
				} finally {
					await unlink(credPath).catch(() => {});
				}
				const mounted = findMount(await readMountTable(), mountPoint);
				if (!mounted) {
					throw new Error(`mount reported success but ${mountPoint} is not listed in /proc/mounts`);
				}
				console.log(`✓ NAS mounted at ${mountPoint} from ${mounted.source}`);
			}

			const destFolder = join(mountPoint, folder);
			console.log(`Creating destination folder: ${destFolder}`);
			await mkdir(destFolder, { recursive: true });

			const testFile = join(destFolder, `.test_write_${process.pid}_${Date.now()}`);
			await writeFile(testFile, '');
			await unlink(testFile);
			console.log('✓ Write permissions verified');

			const destPath = join(destFolder, backupName);
			console.log(`Copying backup to: ${destPath}`);
			// Absolute paths, and cwd stays the app directory, so this process does not
			// hold the mount point open when umount runs.
			const copyCwd = process.cwd();
			try {
				await run('rsync', ['-a', `${localPath}/`, `${destPath}/`], copyCwd);
				console.log('✓ Backup copied via rsync');
			} catch {
				await run('cp', ['-r', localPath, destPath], copyCwd);
				console.log('✓ Backup copied via cp');
			}

			console.log(`✓ Backup transferred to NAS: ${reportedPath}`);
			return reportedPath;
		} catch (error) {
			transferError = error;
			const errorMessage = error instanceof Error ? error.message : String(error);
			console.error(`NAS transfer error: ${errorMessage}`);
			throw new Error(`Failed to transfer backup to NAS: ${errorMessage}`);
		} finally {
			const mountedBeforeCleanup = findMount(await readMountTable(), mountPoint);
			if (mountedBeforeCleanup) {
				try {
					await unmountIfPresent();
					console.log(`✓ Unmounted ${mountPoint}`);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					console.error(`Failed to unmount ${mountPoint} after retry and lazy unmount: ${detail}`);
					if (!transferError) {
						throw new Error(`Backup was copied but ${mountPoint} stayed mounted: ${detail}`);
					}
				}
			}
		}
	}
}

/**
 * Clean up old local backups based on retention policy
 */
async function cleanupOldBackups(): Promise<number> {
	const backupBaseDir = join(process.cwd(), CONFIG.BACKUP_LOCAL_DIR);

	if (!existsSync(backupBaseDir)) {
		return 0;
	}

	const now = new Date();
	const retentionMs = CONFIG.BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;
	const cutoffDate = new Date(now.getTime() - retentionMs);

	const backups = await readdir(backupBaseDir);
	let deletedCount = 0;

	for (const backup of backups) {
		const backupPath = join(backupBaseDir, backup);
		const stats = await stat(backupPath);

		if (stats.isDirectory() && stats.mtime < cutoffDate) {
			await rm(backupPath, { recursive: true, force: true });
			console.log(`✓ Deleted old backup: ${backup}`);
			deletedCount++;
		}
	}

	if (deletedCount > 0) {
		console.log(`✓ Cleaned up ${deletedCount} old backup(s)`);
	}

	return deletedCount;
}

/**
 * Perform a complete backup operation
 */
export async function performBackup(): Promise<BackupResult> {
	const startTime = new Date();

	console.log('========================================');
	console.log(`Starting backup at ${startTime.toISOString()}`);
	console.log('========================================');

	try {
		// Step 1: Create local backup
		console.log('\n[1/3] Creating local backup...');
		const { path: localPath, size } = await createLocalBackup();
		console.log(`✓ Local backup created: ${localPath} (${(size / 1024 / 1024).toFixed(2)} MB)`);

		// Step 2: Transfer to NAS (if credentials configured)
		let nasPath: string | undefined;
		if (CONFIG.BACKUP_NAS_USERNAME && CONFIG.BACKUP_NAS_PASSWORD) {
			console.log('\n[2/3] Transferring to NAS...');
			nasPath = await transferToNAS(localPath);
		} else {
			console.log('\n[2/3] Skipping NAS transfer (credentials not configured)');
		}

		// Step 3: Clean up old backups
		console.log('\n[3/3] Cleaning up old backups...');
		await cleanupOldBackups();

		const endTime = new Date();
		const duration = (endTime.getTime() - startTime.getTime()) / 1000;

		console.log('\n========================================');
		console.log(`✓ Backup completed successfully in ${duration.toFixed(2)}s`);
		console.log('========================================\n');

		return {
			success: true,
			timestamp: startTime,
			localPath,
			nasPath,
			size
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error';

		console.error('\n========================================');
		console.error(`✗ Backup failed: ${errorMessage}`);
		console.error('========================================\n');

		return {
			success: false,
			timestamp: startTime,
			error: errorMessage
		};
	}
}

/**
 * Get status of backup configuration
 */
export function getBackupStatus(): {
	enabled: boolean;
	schedule: string;
	nasConfigured: boolean;
	lastBackup?: Date;
} {
	return {
		enabled: CONFIG.BACKUP_ENABLED,
		schedule: CONFIG.BACKUP_CRON,
		nasConfigured: !!(CONFIG.BACKUP_NAS_USERNAME && CONFIG.BACKUP_NAS_PASSWORD)
	};
}
