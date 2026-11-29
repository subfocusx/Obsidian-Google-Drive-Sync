/**
 * Confirmation dialog for undoing a pending local file operation.
 * @module ui/confirm-undo-modal
 */

import { Modal, Notice, Setting } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import { folderMimeType } from '../services/drive-client';
import { splitPath, unSplitPath } from '../utils/path-utils';
import { batchAsync, foldersToBatches } from '../utils/batch';
import { decryptData, isEncrypted } from '../services/crypto/crypto-service';
import { TIMINGS } from '../constants';

/**
 * Modal dialog for confirming the undo/reversion of a pending local change.
 */
export class ConfirmUndoModal extends Modal {
	proceed: (res: boolean) => void;
	t: ObsidianGoogleDrive;
	filePathToId: Record<string, string>;

	/**
	 * Creates a new ConfirmUndoModal.
	 *
	 * @param t - Plugin instance.
	 * @param operation - The pending operation being reverted ('create' | 'delete' | 'modify').
	 * @param files - List of affected file paths.
	 * @param proceed - Resolution callback receiving true if confirmed, false otherwise.
	 */
	constructor(
		t: ObsidianGoogleDrive,
		operation: 'create' | 'delete' | 'modify',
		files: string[],
		proceed: (res: boolean) => void,
	) {
		super(t.app);
		this.t = t;
		this.filePathToId = Object.fromEntries(
			Object.entries(this.t.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		const operationMap = {
			create: 'creating',
			delete: 'deleting',
			modify: 'modifying',
		};

		this.setTitle('Undo confirmation');
		this.contentEl
			.createEl('p')
			.setText(
				`Are you sure you want to undo ${operationMap[operation]} the following file(s):`,
			);
		this.contentEl.createEl('ul').append(
			...files.map((file) => {
				const li = this.contentEl.createEl('li');
				li.addClass('operation-file');
				li.setText(file);
				return li;
			}),
		);
		this.proceed = proceed;
		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Confirm')
					.setCta()
					.onClick(async () => {
						btn.setDisabled(true);
						if (operation === 'delete') {
							await this.handleDelete(files);
						}
						if (operation === 'create') {
							await this.handleCreate(files[0] as string);
						}
						if (operation === 'modify') {
							await this.handleModify(files[0] as string);
						}
						this.proceed(true);
						this.close();
					}),
			);
	}

	override onClose(): void {
		this.proceed(false);
	}

	async handleDelete(paths: string[]): Promise<void> {
		const files = await this.t.drive.searchFiles({
			include: ['id', 'mimeType', 'properties', 'modifiedTime'],
			matches: paths.map((path) => ({ properties: splitPath(path) })),
		});
		if (!files) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		const pathToFile = Object.fromEntries(
			files.map((file) => [unSplitPath(file.properties), file]),
		);

		const deletedFolders = paths.filter(
			(path) => pathToFile[path]?.mimeType === folderMimeType,
		);

		if (deletedFolders.length) {
			const batches = foldersToBatches(deletedFolders);
			for (const batch of batches) {
				await Promise.all(
					batch.map((folder) => this.t.createFolder(folder)),
				);
			}
		}

		const deletedFiles = paths.filter(
			(path) => pathToFile[path]?.mimeType !== folderMimeType,
		);

		await batchAsync(
			deletedFiles.map((path) => async () => {
				const fileId = pathToFile[path]?.id || this.filePathToId[path];
				if (!fileId) return;

				let onlineFile = await this.t.drive
					.getFile(fileId)
					.arrayBuffer();
				if (!onlineFile) {
					new Notice('An error occurred fetching Google Drive files.');
					return;
				}

				if (isEncrypted(onlineFile)) {
					if (!this.t.settings.e2eePassword) {
						new Notice(
							`E2EE password required to decrypt ${path}.`,
							TIMINGS.NOTICE_LONG_MS,
						);
						return;
					}
					try {
						onlineFile = await decryptData(
							onlineFile,
							this.t.settings.e2eePassword,
						);
					} catch {
						new Notice(
							`E2EE decryption failed for ${path}. Invalid password?`,
							TIMINGS.NOTICE_LONG_MS,
						);
						return;
					}
				}

				this.t.settings.driveIdToPath[fileId] = path;
				return this.t.createFile(
					path,
					onlineFile,
					pathToFile[path]?.modifiedTime,
				);
			}),
		);
	}

	async handleCreate(path: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!file) return;
		return this.t.deleteFile(file);
	}

	async handleModify(path: string): Promise<void> {
		const file = this.app.vault.getFileByPath(path);
		if (!file) return;

		let fileId = this.filePathToId[path];
		if (!fileId) {
			fileId = await this.t.drive.idFromPath(path);
		}
		if (!fileId) {
			new Notice(`File not found on Google Drive: ${path}`);
			return;
		}

		let [onlineFile, metadata] = await Promise.all([
			this.t.drive.getFile(fileId).arrayBuffer(),
			this.t.drive.getFileMetadata(fileId),
		]);
		if (!onlineFile || !metadata) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		if (isEncrypted(onlineFile)) {
			if (!this.t.settings.e2eePassword) {
				new Notice(
					`E2EE password required to decrypt ${path}.`,
					TIMINGS.NOTICE_LONG_MS,
				);
				return;
			}
			try {
				onlineFile = await decryptData(
					onlineFile,
					this.t.settings.e2eePassword,
				);
			} catch {
				new Notice(
					`E2EE decryption failed for ${path}. Invalid password?`,
					TIMINGS.NOTICE_LONG_MS,
				);
				return;
			}
		}

		return this.t.modifyFile(file, onlineFile, metadata.modifiedTime);
	}
}
