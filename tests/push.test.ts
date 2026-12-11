import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class Element {
		texts: string[] = [];
		children: Element[] = [];
		createEl() {
			const child = new Element();
			this.children.push(child);
			return child;
		}
		createDiv() {
			const child = new Element();
			this.children.push(child);
			return child;
		}
		createSpan() {
			const child = new Element();
			this.children.push(child);
			return child;
		}
		setText(text = '') {
			this.texts.push(text);
		}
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
import { computeMd5 } from '../src/services/sync/hash-service';
import { ConfirmUndoModal } from '../src/ui/confirm-undo-modal';
import { ConfirmMassDeleteModal } from '../src/ui/confirm-mass-delete-modal';

describe('push', () => {
	it('blocks a bulk deletion during auto-push and keeps the queue', async () => {
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const operations: Record<string, 'delete'> = {};
		const driveIdToPath: Record<string, string> = {};
		for (let index = 0; index < 10; index++) {
			operations[`note-${index}.md`] = 'delete';
			driveIdToPath[`id-${index}`] = `note-${index}.md`;
		}

		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => ({ changes: [] })),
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
					adapter: { exists: vi.fn(async () => false) },
					getAllLoadedFiles: vi.fn(() => []),
					getAbstractFileByPath: vi.fn(() => null),
					getFileByPath: vi.fn(() => null),
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations,
				driveIdToPath,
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
			clearAutoPushTimer: vi.fn(),
			resumeAutoPushIfNeeded: vi.fn(),
		};

		// Auto-push (skipConfirmation) must never wipe the vault on its own.
		await push(plugin as never, true);

		expect(drive.batchDelete).not.toHaveBeenCalled();
		expect(Object.keys(plugin.settings.operations)).toHaveLength(10);
		expect(plugin.resumeAutoPushIfNeeded).not.toHaveBeenCalled();
		expect(plugin.clearAutoPushTimer).toHaveBeenCalled();
	});

	it('remembers the synchronized content of uploaded notes', async () => {
		const root = { path: '' };
		const created = new TFile();
		const modified = new TFile();
		Object.assign(created, { path: 'new.md', name: 'new.md', parent: root });
		Object.assign(modified, {
			path: 'changed.md',
			name: 'changed.md',
			parent: root,
		});
		const files = new Map<string, TFile>([
			[created.path, created],
			[modified.path, modified],
		]);
		const plaintext = new Uint8Array([1, 2, 3]).buffer;
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => ({ changes: [] })),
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
					readBinary: vi.fn(async () => plaintext),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: {
					'new.md': 'create',
					'changed.md': 'modify',
				},
				driveIdToPath: {
					'changed-id': 'changed.md',
					'deleted-id': 'deleted.md',
				},
				syncedHashes: {
					'deleted.md': computeMd5(plaintext),
				} as Record<string, string>,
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
			resumeAutoPushIfNeeded: vi.fn(),
		};

		await push(plugin as never, true);

		expect(plugin.settings.syncedHashes['new.md']).toBe(computeMd5(plaintext));
		expect(plugin.settings.syncedHashes['changed.md']).toBe(
			computeMd5(plaintext),
		);
		// A path that no longer exists must not keep a stale base around.
		expect(plugin.settings.syncedHashes).not.toHaveProperty('deleted.md');
	});

	it('stores the plaintext hash of an encrypted upload', async () => {
		const root = { path: '' };
		const created = new TFile();
		Object.assign(created, { path: 'secret.md', name: 'secret.md', parent: root });
		const plaintext = new TextEncoder().encode('# secret note').buffer;
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => ({ changes: [] })),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async (_blob: Blob) => 'created-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => true) },
					getAllLoadedFiles: vi.fn(() => [created]),
					getAbstractFileByPath: vi.fn(() => created),
					getFileByPath: vi.fn(() => created),
					readBinary: vi.fn(async () => plaintext),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: { 'secret.md': 'create' },
				driveIdToPath: {},
				syncedHashes: {} as Record<string, string>,
				e2eeEnabled: true,
				e2eePassword: 'vault-passphrase',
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
			resumeAutoPushIfNeeded: vi.fn(),
		};

		await push(plugin as never, true);

		// The base must be comparable with pull, which hashes the decrypted remote note.
		expect(plugin.settings.syncedHashes['secret.md']).toBe(
			computeMd5(plaintext),
		);
		const uploaded = drive.uploadFile.mock.calls[0]![0];
		const uploadedBytes = new Uint8Array(await uploaded.arrayBuffer());
		expect(computeMd5(new Uint8Array(uploadedBytes).buffer)).not.toBe(
			computeMd5(plaintext),
		);
	});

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
			getChanges: vi.fn(async () => ({ changes: [] })),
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

	const makePushPlugin = (
		vaultFiles: TFile[],
		settings: {
			operations: Record<string, 'create' | 'delete' | 'modify'>;
			driveIdToPath: Record<string, string>;
		},
		driveOverrides: Record<string, unknown> = {},
	) => {
		const files = new Map(vaultFiles.map((file) => [file.path, file]));
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => ({ changes: [] })),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'uploaded-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
			...driveOverrides,
		};
		const plugin = {
			syncing: false,
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			app: {
				vault: {
					configDir: '.config',
					readBinary: vi.fn(async () => new ArrayBuffer(2)),
					getAllLoadedFiles: () => vaultFiles,
					getFileByPath: (p: string) => files.get(p) ?? null,
					getAbstractFileByPath: (p: string) => files.get(p) ?? null,
					adapter: { exists: vi.fn(async () => true) },
				},
			},
			settings: {
				rootFolderId: '',
				lastSyncedAt: 0,
				changesToken: 'changes',
				e2eeEnabled: false,
				e2eePassword: '',
				...settings,
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => true),
			abortSync: vi.fn(),
			resumeAutoPushIfNeeded: vi.fn(),
		};
		return { plugin, drive, syncNotice };
	};

	it('keeps a failed modification queued for the next run', async () => {
		const note = new TFile();
		Object.assign(note, { path: 'note.md', name: 'note.md' });
		const { plugin } = makePushPlugin(
			[note],
			{ operations: { 'note.md': 'modify' }, driveIdToPath: { 'note-id': 'note.md' } },
			{ updateFile: vi.fn(async () => undefined) },
		);

		await push(plugin as never, true);

		expect(plugin.settings.operations).toEqual({ 'note.md': 'modify' });
		expect(plugin.resumeAutoPushIfNeeded).toHaveBeenCalled();
	});

	it('does not queue again what was already uploaded when a later file fails', async () => {
		const first = new TFile();
		const second = new TFile();
		Object.assign(first, { path: 'a.md', name: 'a.md' });
		Object.assign(second, { path: 'b.md', name: 'b.md' });
		let uploads = 0;
		const { plugin, drive } = makePushPlugin(
			[first, second],
			{ operations: { 'a.md': 'create', 'b.md': 'create' }, driveIdToPath: {} },
			{
				uploadFile: vi.fn(async (_blob: unknown, name: string) => {
					uploads++;
					if (name === 'b.md') throw new Error('network reset');
					return 'id-a';
				}),
			},
		);

		await expect(push(plugin as never, true)).rejects.toThrow('network reset');

		// a.md made it to Drive, so only the failed b.md is left in the queue.
		expect(plugin.settings.operations).toEqual({ 'b.md': 'create' });
		expect(plugin.settings.driveIdToPath).toEqual({ 'id-a': 'a.md' });

		drive.uploadFile.mockImplementation(async () => 'id-b');
		await push(plugin as never, true);

		expect(uploads).toBe(2);
		// One Drive file per path, no duplicates.
		expect(plugin.settings.driveIdToPath).toEqual({
			'id-a': 'a.md',
			'id-b': 'b.md',
		});
	});

	it('never deletes the vault root folder on Google Drive', async () => {
		const note = new TFile();
		Object.assign(note, { path: 'note.md', name: 'note.md' });
		const { plugin, drive } = makePushPlugin(
			[note],
			// Legacy state: the vault root folder was mapped to the empty path.
			{ operations: { '': 'delete' }, driveIdToPath: { 'root-id': '' } },
		);
		plugin.settings.rootFolderId = 'root-id';

		await push(plugin as never, true);

		expect(drive.batchDelete).not.toHaveBeenCalled();
		expect(plugin.settings.driveIdToPath).toHaveProperty('root-id');
	});

	it('encrypts notes before uploading when E2EE is enabled', async () => {
		let uploadedBlob: Blob | undefined;
		const drive = {
			batchDelete: vi.fn(async () => true),
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => ({ changes: [] })),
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

describe('ConfirmMassDeleteModal', () => {
	const collectTexts = (el: { texts?: string[]; children?: unknown[] }): string[] => [
		...(el.texts ?? []),
		...(el.children ?? []).flatMap((child) =>
			collectTexts(child as { texts?: string[]; children?: unknown[] }),
		),
	];

	it('states that deleted files go to the Drive trash when useDriveTrash is enabled', () => {
		const modal = new ConfirmMassDeleteModal(
			{ app: {}, settings: { useDriveTrash: true } } as never,
			['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
			10,
			vi.fn(),
		);
		const allText = collectTexts(modal.contentEl as never).join(' ');
		expect(allText).toContain('Google Drive trash');
		expect(allText).not.toContain('permanently removed');
	});

	it('warns about permanent deletion when useDriveTrash is disabled', () => {
		const modal = new ConfirmMassDeleteModal(
			{ app: {}, settings: { useDriveTrash: false } } as never,
			['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
			10,
			vi.fn(),
		);
		const allText = collectTexts(modal.contentEl as never).join(' ');
		expect(allText).toContain('permanently removed');
	});
});
