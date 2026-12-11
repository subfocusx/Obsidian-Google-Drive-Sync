import { beforeEach, describe, expect, it, vi } from 'vitest';

const notices = vi.hoisted(() => [] as string[]);

vi.mock('obsidian', () => {
	class TFile {
		path: string;
		stat?: { mtime: number; ctime: number; size: number };
		constructor(path = '') {
			this.path = path;
		}
	}
	class TFolder {
		path: string;
		children: { path: string }[] = [];
		constructor(path = '') {
			this.path = path;
		}
	}
	return {
		Notice: class {
			constructor(message: string) {
				notices.push(message);
			}
		},
		requestUrl: vi.fn(),
		TAbstractFile: class {},
		TFile,
		TFolder,
	};
});

import { TFile } from 'obsidian';
import { pull } from '../src/services/sync-pull';
import { computeMd5 } from '../src/services/sync/hash-service';

/**
 * A vault + Drive simulation of the real-world scenario that produced dozens of conflict
 * copies: a daily note appended to on a phone while the desktop keeps the note open.
 *
 * Every cycle below goes through the real `pull()` implementation, with the local file and
 * the Drive entry kept in a mutable fake so the state advances like it does on a device.
 */
const NOTE_PATH = 'Daily/2026-12-11.md';
const encoder = new TextEncoder();

interface FakeDriveFile {
	content: string;
	modifiedTime: number;
}

const createDevice = () => {
	const file = new TFile();
	file.path = NOTE_PATH;
	const local: { content: string; mtime: number; file: TFile } = {
		content: '',
		mtime: 0,
		file,
	};
	/** Mirrors what Obsidian reports for a file on disk. */
	const stamp = () =>
		Object.assign(file, {
			stat: { mtime: local.mtime, ctime: local.mtime, size: 0 },
		});
	const drive: { file: FakeDriveFile | undefined } = { file: undefined };
	const copies: string[] = [];

	const plugin = {
		accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
		app: {
			vault: {
				configDir: 'config',
				adapter: {
					exists: vi.fn(async () => true),
					stat: vi.fn(async () => ({ type: 'file', mtime: local.mtime })),
					trashLocal: vi.fn(async () => true),
					trashSystem: vi.fn(async () => true),
					remove: vi.fn(async () => undefined),
					readBinary: vi.fn(async () => encoder.encode(local.content).buffer),
					list: vi.fn(async () => ({ files: [], folders: [] })),
					rmdir: vi.fn(async () => undefined),
				},
				getAllLoadedFiles: vi.fn(() => [local.file]),
				getAbstractFileByPath: vi.fn(() => local.file),
				getFileByPath: vi.fn(() => local.file),
				getFolderByPath: vi.fn(() => null),
				getFiles: vi.fn(() => []),
				readBinary: vi.fn(async () => encoder.encode(local.content).buffer),
				getConfig: vi.fn(() => 'local'),
			},
		},
		settings: {
			rootFolderId: 'root',
			lastSyncedAt: 0,
			excludedPatterns: '',
			changesToken: 'changes',
			driveIdToPath: {} as Record<string, string>,
			operations: {} as Record<string, 'create' | 'delete' | 'modify'>,
			syncedHashes: {} as Record<string, string>,
			e2eeEnabled: false,
			e2eePassword: '',
		},
		drive: {
			searchFiles: vi.fn(async () =>
				drive.file
					? [
							{
								id: 'note-id',
								mimeType: 'text/markdown',
								properties: { path: NOTE_PATH },
								modifiedTime: new Date(
									drive.file.modifiedTime,
								).toISOString(),
							},
						]
					: [],
			),
			getChanges: vi.fn(async () => ({
				changes: [],
				newStartPageToken: 'next-token',
			})),
			getFile: vi.fn(() => ({
				arrayBuffer: vi.fn(async () =>
					encoder.encode(drive.file?.content ?? '').buffer,
				),
			})),
			deleteFilesMinimumOperations: vi.fn(async () => undefined),
		},
		abortSync: vi.fn(),
		endSync: vi.fn(async () => true),
		createFolder: vi.fn(),
		createFile: vi.fn(async (path: string) => {
			copies.push(path);
		}),
		modifyFile: vi.fn(
			async (
				_file: TFile,
				content: ArrayBuffer,
				modificationDate?: string | number | Date,
			) => {
				local.content = new TextDecoder().decode(content);
				if (modificationDate) {
					local.mtime = new Date(modificationDate).getTime();
				}
			},
		),
		upsertFile: vi.fn(async (_path: string, content: ArrayBuffer) => {
			local.content = new TextDecoder().decode(content);
		}),
	};

	const sync = async () => {
		// The vault hands the current modification time to the plugin through TFile#stat.
		stamp();
		await pull(plugin as never, true);
		// A pull writes downloaded content through modifyFile/upsertFile, which in Obsidian
		// also refreshes the file on disk. Mirror that here so the next cycle starts from
		// the real state of the vault.
		stamp();
	};

	return { plugin, local, drive, copies, sync };
};

describe('Conflict loop simulation', () => {
	beforeEach(() => {
		notices.length = 0;
	});

	it('follows a phone that keeps appending without creating conflict copies', async () => {
		const device = createDevice();

		// Desktop already synced the note once.
		device.local.content = '# Day\n\nfirst line';
		device.local.mtime = 1_000;
		device.drive.file = { content: '# Day\n\nfirst line', modifiedTime: 1_000 };
		device.plugin.settings.syncedHashes[NOTE_PATH] = computeMd5(
			encoder.encode(device.local.content).buffer,
		);
		device.plugin.settings.driveIdToPath = { 'note-id': NOTE_PATH };

		for (let index = 1; index <= 3; index++) {
			// The phone appends a paragraph; the desktop never edits the note.
			device.drive.file = {
				content: `${device.drive.file.content}\n\nparagraph ${index}`,
				modifiedTime: 1_000 + index * 1_000,
			};

			await device.sync();

			expect(device.copies).toHaveLength(0);
			expect(device.local.content).toBe(device.drive.file.content);
			expect(device.plugin.settings.operations).toEqual({});
		}
	});

	it('keeps one conflict copy per competing version and converges afterwards', async () => {
		const device = createDevice();

		device.local.content = '# Day\n\nbase';
		device.local.mtime = 1_000;
		device.drive.file = { content: '# Day\n\nbase', modifiedTime: 1_000 };
		device.plugin.settings.syncedHashes[NOTE_PATH] = computeMd5(
			encoder.encode(device.local.content).buffer,
		);
		device.plugin.settings.driveIdToPath = { 'note-id': NOTE_PATH };

		// Both sides edit: the desktop at 1500, the phone at 2000 (newer wins the note).
		device.local.content = '# Day\n\nbase\n\ndesktop draft';
		device.local.mtime = 1_500;
		device.plugin.settings.operations[NOTE_PATH] = 'modify';
		device.drive.file = {
			content: '# Day\n\nbase\n\nphone transcript',
			modifiedTime: 2_000,
		};

		await device.sync();

		// The newer remote version keeps the note, the local draft survives in one copy.
		expect(device.local.content).toBe('# Day\n\nbase\n\nphone transcript');
		expect(device.copies).toHaveLength(1);
		expect(device.plugin.settings.operations).toEqual({});

		// Repeated syncs with nothing new must not produce more copies.
		await device.sync();
		await device.sync();

		expect(device.copies).toHaveLength(1);
		expect(device.local.content).toBe('# Day\n\nbase\n\nphone transcript');
	});

	it('does not let a stale local copy revert a newer note on Drive', async () => {
		const device = createDevice();

		device.local.content = '# Day\n\nstale stub';
		device.local.mtime = 1_000;
		device.drive.file = { content: '# Day\n\nstale stub', modifiedTime: 1_000 };
		device.plugin.settings.syncedHashes[NOTE_PATH] = computeMd5(
			encoder.encode(device.local.content).buffer,
		);
		device.plugin.settings.driveIdToPath = { 'note-id': NOTE_PATH };

		// Drive moves on, the desktop copy never changes (it was simply left open).
		device.drive.file = {
			content: '# Day\n\nfull transcript from the phone',
			modifiedTime: 5_000,
		};

		await device.sync();

		expect(device.local.content).toBe(
			'# Day\n\nfull transcript from the phone',
		);
		expect(device.copies).toHaveLength(0);
		// Nothing is queued to be pushed, so Drive cannot be reverted by the next sync.
		expect(device.plugin.settings.operations).toEqual({});
	});
});
