import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class Element {}
	interface MockButtonState {
		text?: string;
		click?: () => void | Promise<void>;
	}
	const buttons: MockButtonState[] = [];
	class Modal {
		app: unknown;
		contentEl = new Element();
		constructor(app: unknown) {
			this.app = app;
		}
		setTitle() {}
		setContent() {}
		open() {
			for (let i = buttons.length - 1; i >= 0; i--) {
				const button = buttons[i];
				if (button?.text === 'Reset!') {
					void button.click?.();
					break;
				}
			}
		}
		close() {
			(this as { onClose?: () => void }).onClose?.();
		}
	}
	class Setting {
		constructor(_element: unknown) {}
		addButton(configure: (button: unknown) => void) {
			const state: { text?: string; click?: () => void | Promise<void> } = {};
			const button = {
				setButtonText(text: string) {
					state.text = text;
					return button;
				},
				setDestructive: () => button,
				setCta: () => button,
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
	class TAbstractFile {
		path = '';
	}
	class TFile extends TAbstractFile {}
	return {
		Modal,
		Notice: class {},
		Setting,
		TAbstractFile,
		TFile,
		TFolder: class extends TAbstractFile {},
		requestUrl: vi.fn(),
	};
});

import { TFile } from 'obsidian';
import { reset } from '../src/services/sync-reset';
import { ConfirmResetModal } from '../src/ui/confirm-reset-modal';
import { encryptData } from '../src/services/crypto/crypto-service';

describe('reset', () => {
	it('does nothing while another sync is running', async () => {
		const plugin = { syncing: true, startSync: vi.fn() };

		await reset(plugin as never);

		expect(plugin.startSync).not.toHaveBeenCalled();
	});

	it('fully restores created, modified, and deleted files from Drive', async () => {
		const created = new TFile();
		const modified = new TFile();
		Object.assign(created, { path: 'created.md' });
		Object.assign(modified, { path: 'modified.md' });
		const files = new Map([
			[created.path, created],
			[modified.path, modified],
		]);
		const content = new ArrayBuffer(3);
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi
				.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([
					{
						id: 'deleted-id',
						mimeType: 'text/markdown',
						properties: { path: 'deleted.md' },
						modifiedTime: '2025-01-01T00:00:00.000Z',
					},
				]),
			getChanges: vi.fn(async () => ({ changes: [] })),
			deleteFilesMinimumOperations: vi.fn(async () => undefined),
			getFile: vi.fn(() => ({
				arrayBuffer: vi.fn(async () => content),
			})),
			getFileMetadata: vi.fn(async () => ({
				modifiedTime: '2025-02-01T00:00:00.000Z',
			})),
		};
		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: 'config',
					adapter: {
						exists: vi.fn(async () => false),
					},
					getAllLoadedFiles: vi.fn(() => [...files.values()]),
					getAbstractFileByPath: vi.fn((path: string) => files.get(path)),
					getFileByPath: vi.fn((path: string) => files.get(path)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: {
					'created.md': 'create',
					'modified.md': 'modify',
					'deleted.md': 'delete',
				},
				driveIdToPath: {
					'modified-id': 'modified.md',
					'deleted-id': 'deleted.md',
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
			deleteFile: vi.fn(),
			modifyFile: vi.fn(async () => undefined),
			createFile: vi.fn(async () => undefined),
			createFolder: vi.fn(async () => undefined),
		};

		await reset(plugin as never);

		expect(drive.deleteFilesMinimumOperations).toHaveBeenCalledWith([created]);
		expect(plugin.modifyFile).toHaveBeenCalledWith(
			modified,
			content,
			'2025-02-01T00:00:00.000Z',
		);
		expect(plugin.createFile).toHaveBeenCalledWith(
			'deleted.md',
			content,
			'2025-01-01T00:00:00.000Z',
		);
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.endSync).toHaveBeenCalledWith(syncNotice);
	});

	it('resolves a dismissed confirmation as false', () => {
		const proceed = vi.fn();
		const modal = Object.create(
			ConfirmResetModal.prototype,
		) as ConfirmResetModal;
		Object.assign(modal, { proceed });

		modal.onClose();

		expect(proceed).toHaveBeenCalledWith(false);
	});

	it('safely resolves missing driveIdToPath mappings and never calls getFile with undefined', async () => {
		const modified = new TFile();
		Object.assign(modified, { path: 'notes/meeting.md' });
		const files = new Map([[modified.path, modified]]);
		const content = new ArrayBuffer(8);
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };

		const drive = {
			searchFiles: vi
				.fn()
				// pull recently modified check
				.mockResolvedValueOnce([])
				// reset delete lookup
				.mockResolvedValueOnce([
					{
						id: 'resolved-deleted-id',
						mimeType: 'text/markdown',
						properties: { path: 'notes/deleted.md' },
						modifiedTime: '2026-03-01T00:00:00.000Z',
					},
				]),
			getChanges: vi.fn(async () => ({ changes: [] })),
			deleteFilesMinimumOperations: vi.fn(async () => undefined),
			getFile: vi.fn((fileId: string) => {
				if (!fileId || fileId === 'undefined') {
					throw new Error('Called getFile with invalid id: ' + String(fileId));
				}
				return {
					arrayBuffer: vi.fn(async () => content),
				};
			}),
			getFileMetadata: vi.fn(async (fileId: string) => {
				if (!fileId || fileId === 'undefined') {
					throw new Error('Called getFileMetadata with invalid id: ' + String(fileId));
				}
				return {
					modifiedTime: '2026-03-01T00:00:00.000Z',
				};
			}),
		};

		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: 'config',
					adapter: { exists: vi.fn(async () => false) },
					getAllLoadedFiles: vi.fn(() => [...files.values()]),
					getAbstractFileByPath: vi.fn((path: string) => files.get(path)),
					getFileByPath: vi.fn((path: string) => files.get(path)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: {
					'notes/meeting.md': 'modify',
					'notes/deleted.md': 'delete',
				},
				// driveIdToPath is missing the deleted file!
				driveIdToPath: {
					'resolved-meeting-id': 'notes/meeting.md',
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
			deleteFile: vi.fn(),
			modifyFile: vi.fn(async () => undefined),
			createFile: vi.fn(async () => undefined),
			createFolder: vi.fn(async () => undefined),
		};

		await reset(plugin as never);

		expect(drive.getFile).toHaveBeenCalledWith('resolved-meeting-id');
		expect(drive.getFile).toHaveBeenCalledWith('resolved-deleted-id');
		expect(plugin.settings.driveIdToPath['resolved-deleted-id']).toBe(
			'notes/deleted.md',
		);
		expect(plugin.settings.operations).toEqual({});
	});

	it('decrypts encrypted files during reset before writing them locally', async () => {
		const password = 'reset-passphrase-2026';
		const plaintext = new TextEncoder().encode('# Secret Note Content').buffer;
		const encryptedContent = await encryptData(plaintext, password);

		const modified = new TFile();
		Object.assign(modified, { path: 'notes/encrypted.md' });
		const files = new Map([[modified.path, modified]]);
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };

		const drive = {
			searchFiles: vi.fn().mockResolvedValueOnce([]),
			getChanges: vi.fn(async () => ({ changes: [] })),
			deleteFilesMinimumOperations: vi.fn(async () => undefined),
			getFile: vi.fn(() => ({
				arrayBuffer: vi.fn(async () => encryptedContent),
			})),
			getFileMetadata: vi.fn(async () => ({
				modifiedTime: '2026-04-01T00:00:00.000Z',
			})),
		};

		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: 'config',
					adapter: { exists: vi.fn(async () => false) },
					getAllLoadedFiles: vi.fn(() => [...files.values()]),
					getAbstractFileByPath: vi.fn((path: string) => files.get(path)),
					getFileByPath: vi.fn((path: string) => files.get(path)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: { 'notes/encrypted.md': 'modify' },
				driveIdToPath: { 'enc-id': 'notes/encrypted.md' },
				e2eePassword: password,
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
			modifyFile: vi.fn(async () => undefined),
			createFile: vi.fn(async () => undefined),
			createFolder: vi.fn(async () => undefined),
		};

		await reset(plugin as never);

		expect(plugin.modifyFile).toHaveBeenCalledWith(
			modified,
			plaintext,
			'2026-04-01T00:00:00.000Z',
		);
	});
});
