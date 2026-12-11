import { beforeEach, describe, expect, it, vi } from 'vitest';

const notices = vi.hoisted(() => [] as string[]);

vi.mock('obsidian', () => {
	class TFile {
		path: string;
		constructor(path: string) {
			this.path = path;
		}
	}
	class TFolder {
		path: string;
		children: { path: string }[] = [];
		constructor(path: string) {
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

import { pull } from '../src/services/sync-pull';
import { TFile } from 'obsidian';
import { encryptData } from '../src/services/crypto/crypto-service';
import { computeMd5 } from '../src/services/sync/hash-service';

const createPlugin = () => {
	const adapter = {
		exists: vi.fn(async () => false),
		stat: vi.fn(
			async (
				_path: string,
			): Promise<{ type: 'file' | 'folder' } | undefined> =>
				undefined,
		),
		trashLocal: vi.fn(async () => true),
		trashSystem: vi.fn(async () => true),
		remove: vi.fn(async () => undefined),
		list: vi.fn(async () => ({ files: [], folders: [] })),
		rmdir: vi.fn(async () => undefined),
	};
	const vault = {
		adapter,
		configDir: 'config',
		getAllLoadedFiles: vi.fn((): { path: string }[] => []),
		getAbstractFileByPath: vi.fn(
			(_path: string): TFile | null => null,
		),
		getFileByPath: vi.fn((_path: string): TFile | null => null),
		getFolderByPath: vi.fn((_path: string) => null),
		readBinary: vi.fn(async (_file: unknown) => new ArrayBuffer(0)),
		getConfig: vi.fn(() => 'local'),
	};
	return {
		accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
		syncWindowStartedAt: undefined as number | undefined,
		pendingChangesToken: undefined as string | undefined,
		app: { vault },
		settings: {
			rootFolderId: '',
			lastSyncedAt: 0,
			excludedPatterns: '',
			changesToken: 'changes',
			driveIdToPath: {} as Record<string, string>,
			operations: {} as Record<string, 'create' | 'delete' | 'modify'>,
			e2eeEnabled: false,
			e2eePassword: '',
			syncedHashes: {} as Record<string, string>,
		},
		drive: {
			searchFiles: vi.fn(
				async (): Promise<unknown[] | undefined> => [],
			),
			getChanges: vi.fn(
				async (): Promise<{
					changes: {
						removed: boolean;
						fileId: string;
						file?: Record<string, unknown>;
					}[];
					newStartPageToken?: string;
				}> => ({ changes: [], newStartPageToken: 'next-token' }),
			),
			deleteFilesMinimumOperations: vi.fn(async () => undefined),
			getFile: vi.fn(),
		},
		abortSync: vi.fn(),
		endSync: vi.fn(async () => true),
		createFolder: vi.fn(),
		createFile: vi.fn(
			async (_path: string, _content: ArrayBuffer) => undefined,
		),
		modifyFile: vi.fn(),
		upsertFile: vi.fn(),
	};
};

describe('pull', () => {
	beforeEach(() => {
		notices.length = 0;
	});

	it('finishes a silent no-change pull without advancing the checkpoint itself', async () => {
		const plugin = createPlugin();

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.endSync).not.toHaveBeenCalled();
		expect(plugin.abortSync).not.toHaveBeenCalled();
	});

	it('remembers the window start and the changes-feed position for the checkpoint', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(777);
		const plugin = createPlugin();

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.syncWindowStartedAt).toBe(777);
		expect(plugin.pendingChangesToken).toBe('next-token');
	});

	it('aborts when Drive files cannot be listed', async () => {
		const plugin = createPlugin();
		plugin.drive.searchFiles.mockResolvedValueOnce(undefined);

		await expect(pull(plugin as never, true)).resolves.toBe(false);

		expect(plugin.abortSync).toHaveBeenCalledOnce();
	});

	it('reconciles creates, deletes, and renames made while Obsidian was closed', async () => {
		const plugin = createPlugin();
		plugin.settings.driveIdToPath = {
			'old-id': 'old.md',
			'stable-id': 'stable.md',
		};
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([
			{ path: '/' },
			{ path: 'renamed.md' },
			{ path: 'stable.md' },
		]);

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.settings.operations).toEqual({
			'old.md': 'delete',
			'renamed.md': 'create',
		});
	});


	it('ignores Drive entries that do not carry a vault path', async () => {
		const plugin = createPlugin();
		plugin.settings.rootFolderId = 'root-id';
		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				// The sync root folder only carries `vault` metadata, no `path` property.
				id: 'root-id',
				mimeType: 'application/vnd.google-apps.folder',
				properties: { vault: 'Test vault' },
				modifiedTime: '2025-01-01T00:00:00.000Z',
			},
			{
				// A file dropped straight into the Drive folder has no metadata at all.
				id: 'stray-id',
				mimeType: 'text/markdown',
				properties: {},
				modifiedTime: '2025-01-01T00:00:00.000Z',
			},
		]);

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.settings.operations).toEqual({});
		expect(plugin.settings.driveIdToPath).toEqual({});
	});

	it('drops legacy pathless operations instead of deleting the Drive root folder', async () => {
		const plugin = createPlugin();
		plugin.settings.rootFolderId = 'root-id';
		plugin.settings.driveIdToPath = { 'root-id': '' };
		plugin.settings.operations = { '': 'delete' };

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.settings.operations).toEqual({});
	});

	it('never downloads or deletes excluded remote paths', async () => {
		const plugin = createPlugin();
		plugin.settings.excludedPatterns = 'journal/\n*.tmp';
		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'excluded-id',
				mimeType: 'text/markdown',
				properties: { path: 'journal/secret.md' },
				modifiedTime: '2026-12-04T06:00:00.000Z',
			},
			{
				id: 'kept-id',
				mimeType: 'text/markdown',
				properties: { path: 'notes/kept.md' },
				modifiedTime: '2026-12-04T06:00:00.000Z',
			},
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => new ArrayBuffer(2)),
		});

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.upsertFile).toHaveBeenCalledOnce();
		expect(plugin.upsertFile).toHaveBeenCalledWith(
			'notes/kept.md',
			expect.any(ArrayBuffer),
			'2026-12-04T06:00:00.000Z',
		);
		expect(plugin.settings.operations).toEqual({});
	});

	it('does not queue an excluded local file for upload', async () => {
		const plugin = createPlugin();
		plugin.settings.excludedPatterns = 'journal/';
		const excluded = Object.assign(new TFile(), { path: 'journal/draft.md' });
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([
			excluded,
			Object.assign(new TFile(), { path: 'notes/kept.md' }),
		]);
		plugin.settings.operations = { 'journal/draft.md': 'create' };

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.settings.operations).toEqual({
			'notes/kept.md': 'create',
		});

	});

	it('cleans stale operations while preserving config operations', async () => {
		const plugin = createPlugin();
		plugin.settings.driveIdToPath = {
			'stable-id': 'stable.md',
			'missing-id': 'missing.md',
		};
		plugin.settings.operations = {
			'ghost.md': 'create',
			'stable.md': 'delete',
			'missing.md': 'modify',
			'config/plugins/example/data.json': 'modify',
		};
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([
			{ path: '/' },
			{ path: 'stable.md' },
		]);

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.settings.operations).toEqual({
			'stable.md': 'modify',
			'missing.md': 'delete',
			'config/plugins/example/data.json': 'modify',
		});
	});

	it('trashes a local file that was moved to the Drive trash', async () => {
		const plugin = createPlugin();
		const localNote = Object.assign(new TFile(), { path: 'note.md' });
		plugin.settings.driveIdToPath = { 'note-id': 'note.md' };
		plugin.app.vault.getAbstractFileByPath.mockImplementation((path: string) =>
			path === localNote.path ? localNote : null,
		);
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([localNote]);
		plugin.app.vault.adapter.stat.mockResolvedValue({ type: 'file' });
		// Trashing from the Drive web UI is reported as `removed: false` + `trashed: true`.
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [
			{
				removed: false,
				fileId: 'note-id',
				file: { trashed: true, properties: { path: 'note.md' } },
			},
		] });

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.drive.deleteFilesMinimumOperations).toHaveBeenCalledWith([
			localNote,
		]);
		expect(plugin.settings.driveIdToPath).toEqual({});
		expect(plugin.settings.operations).toEqual({});
	});

	it('keeps the local file when a change record is only an update', async () => {
		const plugin = createPlugin();
		const localNote = Object.assign(new TFile(), { path: 'note.md' });
		plugin.settings.driveIdToPath = { 'note-id': 'note.md' };
		plugin.app.vault.getAbstractFileByPath.mockImplementation((path: string) =>
			path === localNote.path ? localNote : null,
		);
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([localNote]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [
			{
				removed: false,
				fileId: 'note-id',
				file: { trashed: false, properties: { path: 'note.md' } },
			},
		] });

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.drive.deleteFilesMinimumOperations).not.toHaveBeenCalled();
		expect(plugin.settings.driveIdToPath).toEqual({ 'note-id': 'note.md' });
	});

	it('uses the preserved ID mapping to trash a remotely deleted config file', async () => {
		const plugin = createPlugin();
		const path = 'config/plugins/example/data.json';
		plugin.settings.driveIdToPath['drive-id'] = path;
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [
			{ removed: true, fileId: 'drive-id' },
		], newStartPageToken: 'next-token' });
		plugin.app.vault.adapter.stat.mockResolvedValueOnce({ type: 'file' });

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.app.vault.adapter.trashLocal).toHaveBeenCalledWith(path);
		expect(plugin.settings.driveIdToPath).not.toHaveProperty('drive-id');
	});

	it('pulls folders and files while applying regular and config deletions', async () => {
		const plugin = createPlugin();
		const deletedFile = new TFile();
		Object.assign(deletedFile, { path: 'deleted.md' });
		const configPath = 'config/plugins/example/data.json';
		plugin.settings.driveIdToPath = {
			'deleted-id': deletedFile.path,
			'config-id': configPath,
		};
		plugin.app.vault.getAbstractFileByPath.mockImplementation(
			(path: string) => (path === deletedFile.path ? deletedFile : null),
		);
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([
			{ path: deletedFile.path },
		]);
		plugin.app.vault.adapter.stat.mockImplementation(async (path: string) =>
			path === configPath ? { type: 'file' as const } : undefined,
		);
		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'folder-id',
				mimeType: 'application/vnd.google-apps.folder',
				properties: { path: 'remote' },
				modifiedTime: '2025-01-01T00:00:00.000Z',
			},
			{
				id: 'note-id',
				mimeType: 'text/markdown',
				properties: { path: 'remote/note.md' },
				modifiedTime: '2025-01-01T00:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [
			{ removed: true, fileId: 'deleted-id' },
			{ removed: true, fileId: 'config-id' },
		], newStartPageToken: 'next-token' });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => new ArrayBuffer(4)),
		});

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.drive.deleteFilesMinimumOperations).toHaveBeenCalledWith([
			deletedFile,
		]);
		expect(plugin.createFolder).toHaveBeenCalledWith('remote');
		expect(plugin.upsertFile).toHaveBeenCalledWith(
			'remote/note.md',
			expect.any(ArrayBuffer),
			'2025-01-01T00:00:00.000Z',
		);
		expect(plugin.app.vault.adapter.trashLocal).toHaveBeenCalledWith(
			configPath,
		);
		expect(plugin.settings.driveIdToPath).toEqual({
			'folder-id': 'remote',
			'note-id': 'remote/note.md',
		});
	});

	it('keeps a remotely deleted folder that still holds local-only notes', async () => {
		const plugin = createPlugin();
		const { TFolder } = await import('obsidian');
		const localOnly = Object.assign(new TFile(), { path: 'Folder/local-only.md' });
		const folder = Object.assign(new TFolder(), {
			path: 'Folder',
			children: [localOnly],
		});
		plugin.settings.driveIdToPath = { 'folder-id': 'Folder' };
		plugin.app.vault.getAbstractFileByPath.mockImplementation(
			(path: string) =>
				(path === folder.path
					? folder
					: path === localOnly.path
						? localOnly
						: null) as never,
		);
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([folder, localOnly]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [
			{ removed: true, fileId: 'folder-id' },
		] });

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		// The local-only note survives and the folder is queued for re-creation.
		expect(plugin.drive.deleteFilesMinimumOperations).toHaveBeenCalledWith([]);
		expect(plugin.settings.operations['Folder']).toBe('create');
	});

	it('removes a remotely deleted folder without queueing it for re-creation', async () => {
		const plugin = createPlugin();
		const { TFolder } = await import('obsidian');
		const child = Object.assign(new TFile(), { path: 'Folder/note.md' });
		const folder = Object.assign(new TFolder(), {
			path: 'Folder',
			children: [child],
		});
		plugin.settings.driveIdToPath = {
			'folder-id': 'Folder',
			'child-id': 'Folder/note.md',
		};
		plugin.app.vault.getAbstractFileByPath.mockImplementation(
			(path: string) =>
				(path === folder.path ? folder : path === child.path ? child : null) as never,
		);
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([folder, child]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [
			{ removed: true, fileId: 'folder-id' },
			{ removed: true, fileId: 'child-id' },
		] });

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.drive.deleteFilesMinimumOperations).toHaveBeenCalledWith([
			folder,
			child,
		]);
		expect(plugin.settings.operations).not.toHaveProperty('Folder');
	});

	it('decrypts encrypted remote files on pull when E2EE password is provided', async () => {
		const plugin = createPlugin();
		const rawText = '# Confidential note from Drive';
		const plaintext = new TextEncoder().encode(rawText).buffer;
		const encrypted = await encryptData(plaintext, 'my-vault-pass');

		plugin.settings.e2eeEnabled = true;
		plugin.settings.e2eePassword = 'my-vault-pass';

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'encrypted-id',
				mimeType: 'text/markdown',
				properties: { path: 'secret.md' },
				modifiedTime: '2026-01-01T00:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [], newStartPageToken: 'next-token' });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encrypted),
		});

		await pull(plugin as never, true);

		expect(plugin.upsertFile).toHaveBeenCalledWith(
			'secret.md',
			expect.any(ArrayBuffer),
			'2026-01-01T00:00:00.000Z',
		);
		const calls = plugin.upsertFile.mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		const writtenBuffer = calls[0]![1] as ArrayBuffer;
		expect(new TextDecoder().decode(writtenBuffer)).toBe(rawText);
	});

	it('safely processes plain unencrypted files even when E2EE is enabled', async () => {
		const plugin = createPlugin();
		const rawText = '# Normal unencrypted note';
		const plaintext = new TextEncoder().encode(rawText).buffer;

		plugin.settings.e2eeEnabled = true;
		plugin.settings.e2eePassword = 'my-vault-pass';

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'plain-id',
				mimeType: 'text/markdown',
				properties: { path: 'normal.md' },
				modifiedTime: '2026-01-01T00:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [], newStartPageToken: 'next-token' });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => plaintext),
		});

		await pull(plugin as never, true);

		expect(plugin.upsertFile).toHaveBeenCalled();
		const calls = plugin.upsertFile.mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		const writtenBuffer = calls[0]![1] as ArrayBuffer;
		expect(new TextDecoder().decode(writtenBuffer)).toBe(rawText);
	});

	it('refuses to overwrite local file if encrypted file arrives without configured password', async () => {
		const plugin = createPlugin();
		const plaintext = new TextEncoder().encode('Protected data').buffer;
		const encrypted = await encryptData(plaintext, 'secret-pass');

		plugin.settings.e2eeEnabled = false;
		plugin.settings.e2eePassword = ''; // User has not entered a password

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'encrypted-id',
				mimeType: 'text/markdown',
				properties: { path: 'locked.md' },
				modifiedTime: '2026-01-01T00:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [], newStartPageToken: 'next-token' });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encrypted),
		});

		await pull(plugin as never, true);

		// Must not write encrypted garbage to vault!
		expect(plugin.upsertFile).not.toHaveBeenCalled();
	});

	it('writes a conflict copy instead of overwriting a remote file created at the same path', async () => {
		const plugin = createPlugin();
		const localNote = Object.assign(new TFile(), {
			path: 'Daily/2026-12-04.md',
		});
		const localContent = new TextEncoder().encode('# Local log entry').buffer;
		const remoteContent = new TextEncoder().encode('# Remote log entry').buffer;

		plugin.app.vault.getAllLoadedFiles.mockReturnValue([localNote]);
		plugin.app.vault.getFileByPath.mockReturnValue(localNote);
		plugin.app.vault.readBinary.mockResolvedValue(localContent);
		plugin.settings.operations[localNote.path] = 'create';

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'remote-note-id',
				mimeType: 'text/markdown',
				properties: { path: localNote.path },
				modifiedTime: '2026-12-04T06:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [] });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => remoteContent),
		});

		await pull(plugin as never, true);

		expect(plugin.createFile).toHaveBeenCalledOnce();
		const [conflictPath, content] = plugin.createFile.mock.calls[0]!;
		expect(conflictPath).toMatch(
			/^Daily\/2026-12-04 \(Conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/,
		);
		expect(content).toBe(remoteContent);
		// The local entry is still pending, it will be pushed as an update.
		expect(plugin.settings.operations[localNote.path]).toBe('modify');
	});

	it('does not create a conflict copy when the local path is a folder', async () => {
		const plugin = createPlugin();
		plugin.settings.operations['Folder/note.md'] = 'create';
		plugin.app.vault.getFileByPath.mockReturnValue(null);
		plugin.app.vault.adapter.stat.mockResolvedValue({ type: 'folder' });
		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'remote-id',
				mimeType: 'text/markdown',
				properties: { path: 'Folder/note.md' },
				modifiedTime: '2026-12-04T06:00:00.000Z',
			},
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => new ArrayBuffer(2)),
		});

		await expect(pull(plugin as never, true)).resolves.toBe(true);

		expect(plugin.createFile).not.toHaveBeenCalled();
		expect(plugin.upsertFile).toHaveBeenCalledOnce();
	});

	it('keeps a local create when the remote copy has the same content', async () => {
		const plugin = createPlugin();
		const localNote = Object.assign(new TFile(), {
			path: 'Daily/2026-12-04.md',
		});
		const sameContent = new TextEncoder().encode('# Same note').buffer;

		plugin.app.vault.getAllLoadedFiles.mockReturnValue([localNote]);
		plugin.app.vault.getFileByPath.mockReturnValue(localNote);
		plugin.app.vault.readBinary.mockResolvedValue(sameContent);
		plugin.settings.operations[localNote.path] = 'create';

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'remote-note-id',
				mimeType: 'text/markdown',
				properties: { path: localNote.path },
				modifiedTime: '2026-12-04T06:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [] });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => sameContent),
		});

		await pull(plugin as never, true);

		expect(plugin.createFile).not.toHaveBeenCalled();
		expect(plugin.upsertFile).not.toHaveBeenCalled();
		expect(plugin.settings.operations[localNote.path]).toBeUndefined();
	});

	it('skips non-downloadable Google Docs Editors files and does not call getFile', async () => {
		const plugin = createPlugin();

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'gdoc-id',
				mimeType: 'application/vnd.google-apps.document',
				properties: { path: 'GoogleDocNote' },
				modifiedTime: '2026-01-01T00:00:00.000Z',
			},
			{
				id: 'gsheet-id',
				mimeType: 'application/vnd.google-apps.spreadsheet',
				properties: { path: 'GoogleSheetData' },
				modifiedTime: '2026-01-01T00:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [], newStartPageToken: 'next-token' });

		await pull(plugin as never, true);

		expect(plugin.drive.getFile).not.toHaveBeenCalled();
		expect(plugin.upsertFile).not.toHaveBeenCalled();
	});

	it('decrypts local encrypted file for hash comparison and writes plaintext instead of conflict', async () => {
		const plugin = createPlugin();
		const password = 'vault-password-2026';
		plugin.settings.e2eePassword = password;

		const plaintext = new TextEncoder().encode('# Note Content').buffer;
		const encryptedRemote = await encryptData(plaintext, password);
		const encryptedLocal = await encryptData(plaintext, password);

		const localNote = Object.assign(new TFile(), { path: 'notes/test.md' });
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([localNote]);
		plugin.app.vault.getFileByPath.mockReturnValue(localNote);
		plugin.app.vault.readBinary.mockResolvedValue(encryptedLocal);
		plugin.settings.operations['notes/test.md'] = 'modify';

		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'remote-note-id',
				mimeType: 'text/markdown',
				properties: { path: 'notes/test.md' },
				modifiedTime: '2026-02-01T00:00:00.000Z',
			},
		]);
		plugin.drive.getChanges.mockResolvedValueOnce({ changes: [], newStartPageToken: 'next-token' });
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encryptedRemote),
		});

		await pull(plugin as never, true);

		// Operation should be cleared as hashes match after local decryption
		expect(plugin.settings.operations['notes/test.md']).toBeUndefined();
		// Local file on disk should be updated with the decrypted plaintext
		expect(plugin.modifyFile).toHaveBeenCalledWith(
			localNote,
			plaintext,
			'2026-02-01T00:00:00.000Z',
		);
	});
});

describe('pull: three-way reconciliation', () => {
	const encoder = new TextEncoder();
	const remoteFile = (path: string, modifiedTime: string, id = 'remote-id') => ({
		id,
		mimeType: 'text/markdown',
		properties: { path },
		modifiedTime,
	});
	const localNote = (path: string, mtime: number) =>
		Object.assign(new TFile(), { path, stat: { mtime } });

	const prepare = (
		local: { path: string; content: string; mtime: number },
		remote: { content: string; modifiedTime: string },
		settings: Record<string, unknown> = {},
	) => {
		const plugin = createPlugin();
		const note = localNote(local.path, local.mtime);
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([note]);
		plugin.app.vault.getFileByPath.mockReturnValue(note);
		plugin.app.vault.readBinary.mockResolvedValue(
			encoder.encode(local.content).buffer,
		);
		plugin.drive.searchFiles.mockResolvedValueOnce([
			remoteFile(local.path, remote.modifiedTime),
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encoder.encode(remote.content).buffer),
		});
		Object.assign(plugin.settings, settings);
		return { plugin, note };
	};

	const REMOTE_DAY = '2026-12-11T11:23:41.179Z';
	const REMOTE_MS = Date.parse(REMOTE_DAY);
	const OLDER = REMOTE_MS - 60_000;
	const NEWER = REMOTE_MS + 60_000;

	it('applies a remote edit when the vault copy is unchanged since the last sync', async () => {
		// The exact situation that produced endless conflict copies: the phone appended to
		// the daily note while this device had the note open but unchanged.
		const { plugin, note } = prepare(
			{ path: 'Daily/2026-12-11.md', content: 'old', mtime: OLDER },
			{ content: 'new from phone', modifiedTime: REMOTE_DAY },
			{
				syncedHashes: { 'Daily/2026-12-11.md': computeMd5(encoder.encode('old').buffer) },
				operations: { 'Daily/2026-12-11.md': 'modify' },
			},
		);

		await pull(plugin as never, true);

		expect(plugin.createFile).not.toHaveBeenCalled();
		expect(plugin.modifyFile).toHaveBeenCalledWith(
			note,
			encoder.encode('new from phone').buffer,
			REMOTE_DAY,
		);
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.settings.syncedHashes?.['Daily/2026-12-11.md']).toBe(
			computeMd5(encoder.encode('new from phone').buffer),
		);
	});

	it('gives the note to the newer remote version and preserves the local edit', async () => {
		const { plugin, note } = prepare(
			{ path: 'Daily/2026-12-11.md', content: 'local draft', mtime: OLDER },
			{ content: 'remote expansion', modifiedTime: REMOTE_DAY },
			{
				syncedHashes: { 'Daily/2026-12-11.md': computeMd5(encoder.encode('base').buffer) },
				operations: { 'Daily/2026-12-11.md': 'modify' },
			},
		);

		await pull(plugin as never, true);

		// Drive is newer: it becomes the note again...
		expect(plugin.modifyFile).toHaveBeenCalledWith(
			note,
			encoder.encode('remote expansion').buffer,
			REMOTE_DAY,
		);
		// ...and the local draft survives in a timestamped copy instead of being pushed over it.
		expect(plugin.createFile).toHaveBeenCalledOnce();
		const [conflictPath, conflictContent] = plugin.createFile.mock.calls[0]!;
		expect(conflictPath).toMatch(
			/^Daily\/2026-12-11 \(Conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/,
		);
		expect(conflictContent).toEqual(encoder.encode('local draft').buffer);
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.settings.syncedHashes?.['Daily/2026-12-11.md']).toBe(
			computeMd5(encoder.encode('remote expansion').buffer),
		);
	});

	it('keeps the newer local edit and preserves the remote version', async () => {
		const { plugin, note } = prepare(
			{ path: 'Daily/2026-12-11.md', content: 'local newer', mtime: NEWER },
			{ content: 'remote older', modifiedTime: REMOTE_DAY },
			{
				syncedHashes: { 'Daily/2026-12-11.md': computeMd5(encoder.encode('base').buffer) },
				operations: { 'Daily/2026-12-11.md': 'modify' },
			},
		);

		await pull(plugin as never, true);

		expect(plugin.modifyFile).not.toHaveBeenCalled();
		expect(plugin.createFile).toHaveBeenCalledOnce();
		const [, conflictContent] = plugin.createFile.mock.calls[0]!;
		expect(conflictContent).toEqual(encoder.encode('remote older').buffer);
		// The local version is the newer one, so it stays queued for the push.
		expect(plugin.settings.operations[note.path]).toBe('modify');
	});

	it('does not create a second copy for the same remote version', async () => {
		const files = {
			'Daily/2026-12-11.md': computeMd5(encoder.encode('base').buffer),
		};
		const first = prepare(
			{ path: 'Daily/2026-12-11.md', content: 'local newer', mtime: NEWER },
			{ content: 'remote older', modifiedTime: REMOTE_DAY },
			{ syncedHashes: { ...files }, operations: { 'Daily/2026-12-11.md': 'modify' } },
		);
		await pull(first.plugin as never, true);
		expect(first.plugin.createFile).toHaveBeenCalledOnce();

		// Next sync: the vault still holds the newer local edit, Drive still holds the same
		// remote version that was just preserved, and the base has advanced to it.
		const second = prepare(
			{ path: 'Daily/2026-12-11.md', content: 'local newer', mtime: NEWER },
			{ content: 'remote older', modifiedTime: REMOTE_DAY },
			{
				syncedHashes: { ...first.plugin.settings.syncedHashes },
				operations: { 'Daily/2026-12-11.md': 'modify' },
			},
		);
		await pull(second.plugin as never, true);

		expect(second.plugin.createFile).not.toHaveBeenCalled();
		expect(second.plugin.settings.operations['Daily/2026-12-11.md']).toBe('modify');
		expect(second.plugin.modifyFile).not.toHaveBeenCalled();
	});

	it('leaves identical content alone and records it as the new base', async () => {
		const shared = 'identical note';
		const { plugin, note } = prepare(
			{ path: 'note.md', content: shared, mtime: OLDER },
			{ content: shared, modifiedTime: REMOTE_DAY },
			{ operations: { 'note.md': 'modify' } },
		);

		await pull(plugin as never, true);

		expect(plugin.createFile).not.toHaveBeenCalled();
		expect(plugin.modifyFile).not.toHaveBeenCalled();
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.settings.syncedHashes?.[note.path]).toBe(
			computeMd5(encoder.encode(shared).buffer),
		);
	});

	it('falls back to a conflict when the path has no sync history', async () => {
		const { plugin } = prepare(
			{ path: 'Daily/2026-12-04.md', content: 'local', mtime: NEWER },
			{ content: 'remote', modifiedTime: REMOTE_DAY },
			{ operations: { 'Daily/2026-12-04.md': 'create' } },
		);

		await pull(plugin as never, true);

		expect(plugin.createFile).toHaveBeenCalledOnce();
		expect(plugin.settings.operations['Daily/2026-12-04.md']).toBe('modify');
	});

	it('compares decrypted content when Drive holds an encrypted note', async () => {
		const plaintext = 'encrypted on the wire, identical locally';
		const encrypted = await encryptData(
			encoder.encode(plaintext).buffer,
			'vault-passphrase',
		);
		const plugin = createPlugin();
		const note = localNote('secret.md', OLDER);
		plugin.app.vault.getFileByPath.mockReturnValue(note);
		plugin.app.vault.readBinary.mockResolvedValue(
			encoder.encode(plaintext).buffer,
		);
		plugin.settings.e2eePassword = 'vault-passphrase';
		plugin.drive.searchFiles.mockResolvedValueOnce([
			remoteFile('secret.md', REMOTE_DAY),
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encrypted),
		});

		await pull(plugin as never, true);

		expect(plugin.createFile).not.toHaveBeenCalled();
		expect(plugin.modifyFile).not.toHaveBeenCalled();
		expect(plugin.settings.syncedHashes?.['secret.md']).toBe(
			computeMd5(encoder.encode(plaintext).buffer),
		);
	});

	it('writes plaintext when an identical note is stored encrypted locally', async () => {
		const plaintext = 'note after a manual Drive download';
		const encrypted = await encryptData(
			encoder.encode(plaintext).buffer,
			'vault-passphrase',
		);
		const plugin = createPlugin();
		const note = localNote('downloaded.md', OLDER);
		plugin.app.vault.getFileByPath.mockReturnValue(note);
		plugin.app.vault.readBinary.mockResolvedValue(encrypted);
		plugin.settings.e2eePassword = 'vault-passphrase';
		plugin.drive.searchFiles.mockResolvedValueOnce([
			remoteFile('downloaded.md', REMOTE_DAY),
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encoder.encode(plaintext).buffer),
		});

		await pull(plugin as never, true);

		expect(plugin.createFile).not.toHaveBeenCalled();
		expect(plugin.modifyFile).toHaveBeenCalledWith(
			note,
			encoder.encode(plaintext).buffer,
			REMOTE_DAY,
		);
	});
});

describe('pull: reconciliation edge cases', () => {
	const encoder = new TextEncoder();

	it('keeps the previous base when writing the downloaded note fails', async () => {
		const plugin = createPlugin();
		const note = Object.assign(new TFile(), {
			path: 'note.md',
			stat: { mtime: 1_000 },
		});
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([note]);
		plugin.app.vault.getFileByPath.mockReturnValue(note);
		plugin.app.vault.readBinary.mockResolvedValue(
			encoder.encode('old').buffer,
		);
		plugin.settings.syncedHashes = {
			'note.md': computeMd5(encoder.encode('old').buffer),
		};
		plugin.modifyFile.mockRejectedValue(new Error('disk full'));
		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'note-id',
				mimeType: 'text/markdown',
				properties: { path: 'note.md' },
				modifiedTime: '2026-12-11T11:23:41.179Z',
			},
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encoder.encode('new').buffer),
		});

		// The failing write aborts the cycle instead of pretending the note is in sync.
		await expect(pull(plugin as never, true)).resolves.toBe(false);

		// The base still describes the local content, so the next pull retries the download
		// instead of treating the stale local copy as synchronized.
		expect(plugin.settings.syncedHashes?.['note.md']).toBe(
			computeMd5(encoder.encode('old').buffer),
		);
	});

	it('keeps the local version when no modification time is available', async () => {
		const plugin = createPlugin();
		const note = Object.assign(new TFile(), { path: 'note.md' });
		plugin.app.vault.getAllLoadedFiles.mockReturnValue([note]);
		plugin.app.vault.getFileByPath.mockReturnValue(note);
		plugin.app.vault.readBinary.mockResolvedValue(
			encoder.encode('local').buffer,
		);
		plugin.settings.syncedHashes = {
			'note.md': computeMd5(encoder.encode('base').buffer),
		};
		plugin.settings.operations['note.md'] = 'modify';
		plugin.drive.searchFiles.mockResolvedValueOnce([
			{
				id: 'note-id',
				mimeType: 'text/markdown',
				properties: { path: 'note.md' },
				modifiedTime: '2026-12-11T11:23:41.179Z',
			},
		]);
		plugin.drive.getFile.mockReturnValue({
			arrayBuffer: vi.fn(async () => encoder.encode('remote').buffer),
		});

		await pull(plugin as never, true);

		// Without a timestamp the plugin keeps its historical behaviour: the local copy stays
		// and the remote version is preserved in a conflict copy.
		expect(plugin.modifyFile).not.toHaveBeenCalled();
		expect(plugin.createFile).toHaveBeenCalledOnce();
		expect(plugin.settings.operations['note.md']).toBe('modify');
	});
});
