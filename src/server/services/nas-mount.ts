import { resolve } from 'path';

export function sanitizeInstanceToken(value: string): string {
	return value
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
}

/**
 * Stable per-copy name. PM2_BACKEND_NAME wins. Under PM2, the process name is
 * next. Otherwise the last two directories are used, because every copy of
 * this app lives in a folder named "accounting" and the parent is what differs
 * (`/home/luhn/accounting` vs `/home/luhn/KofC/accounting`).
 */
export function instanceToken(env: NodeJS.ProcessEnv, cwd: string): string {
	const fromPm2Backend = sanitizeInstanceToken(env.PM2_BACKEND_NAME || '');
	if (fromPm2Backend) return fromPm2Backend;
	if (env.PM2_HOME) {
		const fromProcessName = sanitizeInstanceToken(env.name || '');
		if (fromProcessName) return fromProcessName;
	}
	const parts = resolve(cwd)
		.split(/[\\/]+/)
		.filter(Boolean);
	const fromPath = sanitizeInstanceToken(parts.slice(-2).join('-'));
	return fromPath || 'accounting';
}

export function resolveNasMountPoint(env: NodeJS.ProcessEnv, cwd: string): string {
	const configured = (env.BACKUP_NAS_MOUNT_POINT || '').trim();
	if (configured) return configured;
	return `/mnt/nas_backup-${instanceToken(env, cwd)}`;
}

/**
 * When BACKUP_NAS_FOLDER is unset, include the instance token. The old shared
 * default `accounting-backups` put every copy in the same NAS directory.
 */
export function resolveNasFolder(env: NodeJS.ProcessEnv, cwd: string): string {
	const configured = (env.BACKUP_NAS_FOLDER || '').trim();
	if (configured) return configured;
	return `accounting-backups-${instanceToken(env, cwd)}`;
}

export function assertSafeMountPoint(mountPoint: string): void {
	if (!mountPoint.startsWith('/') || mountPoint.includes('\0') || /[\r\n\s]/.test(mountPoint)) {
		throw new Error(
			`BACKUP_NAS_MOUNT_POINT must be an absolute path without spaces or newlines. Got: ${mountPoint}`
		);
	}
	if (mountPoint.split('/').includes('..')) {
		throw new Error(`BACKUP_NAS_MOUNT_POINT cannot contain "..". Got: ${mountPoint}`);
	}
	if (mountPoint === '/' || mountPoint === '/mnt' || mountPoint === '/mnt/') {
		throw new Error(`BACKUP_NAS_MOUNT_POINT ${mountPoint} is too broad to mount a backup share on.`);
	}
}

export function unescapeMountField(value: string): string {
	return value
		.replace(/\\040/g, ' ')
		.replace(/\\011/g, '\t')
		.replace(/\\012/g, '\n')
		.replace(/\\134/g, '\\');
}

export interface MountEntry {
	source: string;
	mountPoint: string;
}

/** Parse `/proc/mounts`. The match is the whole mount point, not a prefix. */
export function parseProcMounts(text: string): MountEntry[] {
	const mounts: MountEntry[] = [];
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const parts = trimmed.split(' ');
		if (parts.length < 2 || parts[1] === 'on') continue;
		mounts.push({
			source: unescapeMountField(parts[0]),
			mountPoint: unescapeMountField(parts[1])
		});
	}
	return mounts;
}

export function findMount(table: string, mountPoint: string): MountEntry | null {
	for (const entry of parseProcMounts(table)) {
		if (entry.mountPoint === mountPoint) return entry;
	}
	const marker = ` on ${mountPoint} (`;
	for (const line of table.split('\n')) {
		const idx = line.indexOf(marker);
		if (idx > 0) {
			return { source: line.slice(0, idx), mountPoint };
		}
	}
	return null;
}

export function cifsSource(host: string, share: string): string {
	return `//${host}/${share}`;
}

export function isExpectedCifsSource(source: string, host: string, share: string): boolean {
	const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
	return normalize(source) === normalize(cifsSource(host, share));
}

export function sanitizeCifsComponent(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, '');
}

/**
 * Unmount a mount point: one retry, then `umount -l` if it is still busy.
 * `run` is invoked as sudo with the umount arguments.
 */
export async function unmountMountPoint(
	mountPoint: string,
	run: (command: string, args: string[]) => Promise<void>
): Promise<void> {
	const attempts: string[][] = [
		['umount', mountPoint],
		['umount', mountPoint],
		['umount', '-l', mountPoint]
	];
	let lastError: unknown;
	for (let index = 0; index < attempts.length; index++) {
		try {
			await run('sudo', attempts[index]);
			if (index > 0) {
				const how = index === attempts.length - 1 ? 'lazy unmount (umount -l)' : 'retry';
				console.error(`Unmounted ${mountPoint} on ${how}.`);
			}
			return;
		} catch (error) {
			lastError = error;
			if (index === attempts.length - 1) break;
			const detail = error instanceof Error ? error.message : String(error);
			const next = index === 0 ? 'Retrying umount.' : 'Trying lazy unmount (umount -l).';
			console.error(`umount ${mountPoint} failed (${detail}). ${next}`);
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
