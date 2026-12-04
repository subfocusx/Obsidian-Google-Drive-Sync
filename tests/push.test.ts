import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class Element {
		createEl() {
			return new Element();
		}
		createDiv() {
			return new Element();
		}
		createSpan() {
			return new Element();
		}
		setText() {}
		addClass() {}
		empty() {}
		append() {}
	}
	class Modal {
		app: unknown;
		contentEl = new Element();
		constructor(app: unknown) {
			this.app = app;
		}
		setTitle() {}
		open() {
			const confirm = buttons.find((button) => button.text === 'Confirm');
			void confirm?.click?.();
		}
		close() {
			(this as { onClose?: () => void }).onClose?.();
		}
	}
	const buttons: { text?: string; click?: () => void | Promise<void> }[] = [];
	class Setting {
		constructor(_element: unknown) {}
		addButton(configure: (button: unknown) => void) {
			const state: { text?: string; click?: () => void | Promise<void> } = {};
			const button = {
				setButtonText(text: string) {
					state.text = text;
					return button;
				},
				setCta: () => button,
				setDisabled: () => button,
				onClick(click: () => void | Promise<void>) {
					state.click = click;
					return button;
				},
			};
			configure(button);
			buttons.push(state);
			return this;
		}
	}
	class TFile {
		path: string;
		name: string;
		parent?: { path: string };
		constructor(path = '', parent?: { path: string }) {
			this.path = path;
			this.name = path.split('/').at(-1) ?? path;
			this.parent = parent;
		}
	}
	class TFolder extends TFile {}
	return {
		Modal,
		Notice: class {},
		Setting,
		TFile,
		TFolder,
		setIcon: vi.fn(),
		requestUrl: vi.fn(),
		TAbstractFile: class {},
	};
});

import { TFile, TFolder } from 'obsidian';
import { push } from '../src/services/sync-push';
import { isEncrypted } from '../src/services/crypto/crypto-service';
import { ConfirmUndoModal } from '../src/ui/confirm-undo-modal';

describe('push', () => {
	it('does nothing while another sync is running', async () => {
		const plugin = { syncing: true, startSync: vi.fn() };

		await push(plugin as never);

		expect(plugin.startSync).not.toHaveBeenCalled();
	});

	it('pushes creates, modifications, and deletions as one complete sync', async () => {
		const root = { path: '' };
		const folder = new TFolder();
		const created = new TFile();
		const modified = new TFile();
		Object.assign(folder, { path: 'folder', name: 'folder', parent: root });
		Object.assign(created, {
			path: 'folder/new.md',
			name: 'new.md',
			parent: folder,
		});
		Object.assign(modified, {
			path: 'changed.md',
			name: 'changed.md',
			parent: root,
		});
		const files = new Map<string, TFile | TFolder>([
			[folder.path, folder],
			[created.path, created],
			[modified.path, modified],
		]);
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi
				.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([]),
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'created-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => true) },
					getAllLoadedFiles: vi.fn(() => [...files.values()]),
					getAbstractFileByPath: vi.fn((path: string) => files.get(path)),
					getFileByPath: vi.fn((path: string) => files.get(path)),
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: {
					'deleted.md': 'delete',
					folder: 'create',
					'folder/new.md': 'create',
					'changed.md': 'modify',
				},
				driveIdToPath: {
					'deleted-id': 'deleted.md',
					'changed-id': 'changed.md',
					'data-id': '.config/plugins/google-drive-sync/data.json',
				},
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => {
				plugin.syncing = false;
				return true;
			}),
			abortSync: vi.fn(),
		};

		await push(plugin as never);

		expect(drive.batchDelete).toHaveBeenCalledWith(['deleted-id']);
		expect(drive.getRootFolderId).toHaveBeenCalledWith(true);
		expect(drive.createFolder).toHaveBeenCalled();
		expect(drive.uploadFile).toHaveBeenCalled();
		expect(drive.updateFile).toHaveBeenCalledWith(
			'changed-id',
			expect.any(Blob),
			expect.any(Object),
		);
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.endSync).toHaveBeenCalledWith(syncNotice, false);
	});

	it('never deletes the vault root folder on Google Drive', async () => {
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'created-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => true) },
					getAllLoadedFiles: vi.fn(() => []),
					getAbstractFileByPath: vi.fn(() => null),
					getFileByPath: vi.fn(() => null),
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				rootFolderId: 'root-id',
				// Legacy state: the vault root folder was mapped to the empty path.
				operations: { '': 'delete' },
				driveIdToPath: { 'root-id': '' },
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => {
				plugin.syncing = false;
				return true;
			}),
			abortSync: vi.fn(),
		};

		await push(plugin as never, true);

		expect(drive.batchDelete).not.toHaveBeenCalled();
		expect(plugin.settings.driveIdToPath).toHaveProperty('root-id');
	});

	it('encrypts notes before uploading when E2EE is enabled', async () => {
		let uploadedBlob: Blob | undefined;
		const drive = {
			batchDelete: vi.fn(async () => true),
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => []),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'created-id'),
			uploadFile: vi.fn(async (blob: Blob) => {
				uploadedBlob = blob;
				return 'uploaded-id';
			}),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const noteFile = new TFile();
		Object.assign(noteFile, { path: 'Secret.md', name: 'Secret.md' });
		const syncNotice = { setMessage: vi.fn() };

		const plugin = {
			syncing: false,
			accessToken: { token: 'access-token', expiresAt: Date.now() + 3_600_000 },
			app: {
				vault: {
					configDir: '.config',
					readBinary: vi.fn(async () => new TextEncoder().encode('Confidential note text').buffer),
					getAllLoadedFiles: () => [noteFile],
					getFileByPath: (p: string) => (p === 'Secret.md' ? noteFile : null),
					getAbstractFileByPath: (p: string) => (p === 'Secret.md' ? noteFile : null),
					adapter: { exists: vi.fn(async () => true) },
				},
			},
			settings: {
				operations: { 'Secret.md': 'create' },
				driveIdToPath: {},
				e2eeEnabled: true,
				e2eePassword: 'vault-master-key',
				lastSyncedAt: 0,
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => true),
			abortSync: vi.fn(),
		};

		await push(plugin as never, true);

		expect(drive.uploadFile).toHaveBeenCalled();
		expect(uploadedBlob).toBeDefined();
		const buffer = await uploadedBlob!.arrayBuffer();
		expect(isEncrypted(buffer)).toBe(true);
	});

	it('keeps pushing when a pending deletion has no Google Drive file', async () => {
		const root = { path: '' };
		const note = new TFile();
		Object.assign(note, { path: 'note.md', name: 'note.md', parent: root });
		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'uploaded-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const syncNotice = { setMessage: vi.fn() };
		const plugin = {
			syncing: false,
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => false) },
					getAllLoadedFiles: () => [note],
					getAbstractFileByPath: (path: string) =>
						path === 'note.md' ? note : null,
					getFileByPath: (path: string) =>
						path === 'note.md' ? note : null,
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			settings: {
				operations: { 'gone.md': 'delete', 'note.md': 'modify' },
				// `gone.md` is unknown on Drive: its ID mapping was lost.
				driveIdToPath: { 'note-id': 'note.md' },
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => true),
			abortSync: vi.fn(),
		};

		await push(plugin as never, true);

		expect(drive.batchDelete).not.toHaveBeenCalled();
		expect(drive.updateFile).toHaveBeenCalledWith(
			'note-id',
			expect.any(Blob),
			expect.any(Object),
		);
		expect(plugin.settings.operations).toEqual({});
	});

	it('forgets a finished deletion even when a later step throws', async () => {
		const root = { path: '' };
		const note = new TFile();
		Object.assign(note, { path: 'note.md', name: 'note.md', parent: root });
		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'uploaded-id'),
			updateFile: vi.fn(async () => {
				throw new Error('network');
			}),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const syncNotice = { setMessage: vi.fn() };
		const plugin = {
			syncing: false,
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => false) },
					getAllLoadedFiles: () => [note],
					getAbstractFileByPath: (path: string) =>
						path === 'note.md' ? note : null,
					getFileByPath: (path: string) =>
						path === 'note.md' ? note : null,
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			settings: {
				operations: { 'gone.md': 'delete', 'note.md': 'modify' },
				driveIdToPath: { 'gone-id': 'gone.md', 'note-id': 'note.md' },
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => true),
			abortSync: vi.fn(),
		};

		await expect(push(plugin as never, true)).rejects.toThrow('network');

		expect(drive.batchDelete).toHaveBeenCalledWith(['gone-id']);
		expect(plugin.settings.operations).toEqual({ 'note.md': 'modify' });
	});
});

describe('ConfirmUndoModal', () => {
	it('undoes a local create by trashing the created file', async () => {
		const file = { path: 'note.md' };
		const modal = Object.create(
			ConfirmUndoModal.prototype,
		) as ConfirmUndoModal;
		Object.assign(modal, {
			app: { vault: { getAbstractFileByPath: vi.fn(() => file) } },
			t: { deleteFile: vi.fn(async () => undefined) },
		});

		await modal.handleCreate('note.md');

		expect(modal.t.deleteFile).toHaveBeenCalledWith(file);
	});
});
