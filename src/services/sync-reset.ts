/**
 * Reset service: wipes pending local operations and resynchronizes all files from Google Drive.
 * @module services/sync-reset
 */

import { Notice, TAbstractFile, TFile } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import {
	batchAsync,
	folderMimeType,
	foldersToBatches,
	getSyncMessage,
	isDownloadableFile,
} from './drive-client';
import { pull } from './sync-pull';
import { splitPath, unSplitPath } from '../utils/path-utils';
import { ConfirmResetModal } from '../ui/confirm-reset-modal';
import { decryptData, isEncrypted } from './crypto/crypto-service';
import { computeMd5 } from './sync/hash-service';
import { rememberSyncedHash } from './sync/reconcile';
import { TIMINGS } from '../constants';

/**
 * Resets local vault changes by pulling and overwriting from Google Drive state.
 *
 * @param plugin - Plugin instance.
 */
export const reset = async (plugin: ObsidianGoogleDrive): Promise<void> => {
	if (plugin.syncing) return;

	const proceed = await new Promise<boolean>((resolve) => {
		new ConfirmResetModal(plugin, resolve).open();
	});
	if (!proceed) return;

	const syncNotice = await plugin.startSync();
	try {
		if (!(await pull(plugin, true))) return;

		const { vault } = plugin.app;
		const operations = Object.entries(plugin.settings.operations);
		const deletes = operations.filter(([_, op]) => op === 'delete');
		const creates = operations.filter(([_, op]) => op === 'create');
		const modifies = operations.filter(([_, op]) => op === 'modify');

		const filePathToId = Object.fromEntries(
			Object.entries(plugin.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		if (creates.length) {
			await plugin.drive.deleteFilesMinimumOperations(
				creates
					.map(([path]) => vault.getAbstractFileByPath(path))
					.filter((file): file is TAbstractFile => file instanceof TAbstractFile),
			);
		}

		syncNotice.setMessage('Syncing (33%)');

		if (modifies.length) {
			let completed = 0;
			const files = modifies
				.map(([path]) => vault.getFileByPath(path))
				.filter((file): file is TFile => file instanceof TFile);

			// Pre-resolve missing Drive file IDs from Google Drive
			const missingPaths = files
				.map((file) => file.path)
				.filter((path) => !filePathToId[path]);

			if (missingPaths.length) {
				const driveFiles = await plugin.drive.searchFiles({
					include: ['id', 'properties', 'modifiedTime'],
					matches: missingPaths.map((path) => ({
						properties: splitPath(path),
					})),
				});
				driveFiles?.forEach((df) => {
					const resolvedPath = unSplitPath(df.properties);
					if (df.id && resolvedPath) {
						filePathToId[resolvedPath] = df.id;
						plugin.settings.driveIdToPath[df.id] = resolvedPath;
					}
				});
			}

			await batchAsync(
				files.map((file) => async () => {
					const fileId = filePathToId[file.path];
					if (!fileId) {
						console.warn(
							`Cannot reset modified file without Drive ID: ${file.path}`,
						);
						return;
					}

					let [onlineFile, metadata] = await Promise.all([
						plugin.drive.getFile(fileId).arrayBuffer(),
						plugin.drive.getFileMetadata(fileId),
					]);
					if (!onlineFile || !metadata) {
						new Notice('An error occurred fetching Google Drive files.');
						return;
					}

					if (isEncrypted(onlineFile)) {
						if (!plugin.settings.e2eePassword) {
							new Notice(
								`E2EE password required to decrypt ${file.path}.`,
								TIMINGS.NOTICE_LONG_MS,
							);
							return;
						}
						try {
							onlineFile = await decryptData(
								onlineFile,
								plugin.settings.e2eePassword,
							);
						} catch {
							new Notice(
								`E2EE decryption failed for ${file.path}. Invalid password?`,
								TIMINGS.NOTICE_LONG_MS,
							);
							return;
						}
					}

					completed++;
					syncNotice.setMessage(
						getSyncMessage(33, 66, completed, files.length),
					);
					// The vault now holds exactly what Drive has, so this is the new base for
					// the three-way reconciliation.
					rememberSyncedHash(
						plugin.settings,
						file.path,
						computeMd5(onlineFile),
					);
					return plugin.modifyFile(
						file,
						onlineFile,
						metadata.modifiedTime,
					);
				}),
			);
		}

		if (deletes.length) {
			const files = await plugin.drive.searchFiles({
				include: ['id', 'mimeType', 'properties', 'modifiedTime'],
				matches: deletes.map(([path]) => ({
					properties: splitPath(path),
				})),
			});
			if (!files) {
				new Notice('An error occurred fetching Google Drive files.');
				return;
			}

			const pathToFile = Object.fromEntries(
				files.map((file) => [unSplitPath(file.properties), file]),
			);

			const deletedFolders = deletes.filter(
				([path]) => pathToFile[path]?.mimeType === folderMimeType,
			);

			if (deletedFolders.length) {
				const batches = foldersToBatches(
					deletedFolders.map(([path]) => path),
				);
				for (const batch of batches) {
					await Promise.all(
						batch.map((folder) => plugin.createFolder(folder)),
					);
				}
			}

			let completed = 0;
			const deletedFiles = deletes.filter(
				([path]) =>
					pathToFile[path]?.mimeType !== folderMimeType &&
					isDownloadableFile(pathToFile[path]?.mimeType),
			);

			if (deletedFiles.length) {
				await batchAsync(
					deletedFiles.map(([path]) => async () => {
						const fileId = pathToFile[path]?.id || filePathToId[path];
						if (!fileId) {
							console.warn(
								`Cannot restore deleted file without Drive ID: ${path}`,
							);
							return;
						}

						let onlineFile = await plugin.drive
							.getFile(fileId)
							.arrayBuffer();
						if (!onlineFile) {
							new Notice('An error occurred fetching Google Drive files.');
							return;
						}

						if (isEncrypted(onlineFile)) {
							if (!plugin.settings.e2eePassword) {
								new Notice(
									`E2EE password required to decrypt ${path}.`,
									TIMINGS.NOTICE_LONG_MS,
								);
								return;
							}
							try {
								onlineFile = await decryptData(
									onlineFile,
									plugin.settings.e2eePassword,
								);
							} catch {
								new Notice(
									`E2EE decryption failed for ${path}. Invalid password?`,
									TIMINGS.NOTICE_LONG_MS,
								);
								return;
							}
						}

						plugin.settings.driveIdToPath[fileId] = path;
						completed++;
						syncNotice.setMessage(
							getSyncMessage(66, 99, completed, deletedFiles.length),
						);
						rememberSyncedHash(
							plugin.settings,
							path,
							computeMd5(onlineFile),
						);
						return plugin.createFile(
							path,
							onlineFile,
							pathToFile[path]?.modifiedTime,
						);
					}),
				);
			}
		}

		plugin.settings.operations = {};

		if (!(await plugin.endSync(syncNotice))) return;
		new Notice('Reset complete.');
	} finally {
		if (plugin.syncing) plugin.abortSync(syncNotice);
	}
};
