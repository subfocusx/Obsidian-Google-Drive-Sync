/**
 * Synchronization Push service: uploads local creations, modifications, and deletions to Google Drive.
 * @module services/sync-push
 */

import { Notice, TFile, TFolder } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import {
	batchAsync,
	fileNameFromPath,
	foldersToBatches,
	getSyncMessage,
} from './drive-client';
import { pull } from './sync-pull';
import { splitPath, unSplitPath } from '../utils/path-utils';
import { computeMd5 } from './sync/hash-service';
import {
	forgetSyncedHash,
	rememberSyncedHash,
} from './sync/reconcile';
import { ConfirmPushModal } from '../ui/confirm-push-modal';
import { ConfirmMassDeleteModal } from '../ui/confirm-mass-delete-modal';
import {
	describeMassDeletion,
	isMassDeletion,
} from './sync/mass-delete-guard';
import { activityLogger } from './sync/activity-log-service';
import { encryptData, isEncrypted } from './crypto/crypto-service';

/**
 * Pushes pending local vault changes to Google Drive.
 *
 * @param plugin - Plugin instance.
 * @param skipConfirmation - When true, bypasses the modal prompt (used in auto-push).
 */
export const push = async (
	plugin: ObsidianGoogleDrive,
	skipConfirmation = false,
): Promise<void> => {
	if (plugin.syncing) return;
	const initialOperations = Object.entries(plugin.settings.operations).sort(
		([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
	);

	const { vault } = plugin.app;
	const adapter = vault.adapter;

	const proceed =
		skipConfirmation ||
		(await new Promise<boolean>((resolve) => {
			new ConfirmPushModal(plugin, initialOperations, resolve).open();
		}));

	if (!proceed) return;

	activityLogger.log('info', `Push initiated with ${initialOperations.length} pending operation(s)`);

	const syncNotice = await plugin.startSync();
	try {
		if (!(await pull(plugin, true))) return;
		if (!(await plugin.drive.getRootFolderId(true))) {
			new Notice('Could not verify the Google Drive vault folder.');
			return;
		}

		const operations = Object.entries(plugin.settings.operations).filter(
			// A pathless operation is legacy state created from Drive entries that do not
			// belong to the vault file tree (see `isVaultEntry` in the pull service).
			([path]) => path !== '',
		);
		const deletes = operations.filter(([_, op]) => op === 'delete');
		const creates = operations.filter(([_, op]) => op === 'create');
		const modifies = operations.filter(([_, op]) => op === 'modify');
		let massDeletionBlocked = false;

		const pathsToIds = Object.fromEntries(
			Object.entries(plugin.settings.driveIdToPath)
				.filter(([, path]) => path !== '')
				.map(([id, path]) => [path, id]),
		);

		const configOnDrive = await plugin.drive.searchFiles({
			include: ['properties'],
			matches: [{ properties: { config: 'true' } }],
		});
		if (!configOnDrive) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		await Promise.all(
			configOnDrive.map(async ({ properties }) => {
				const path = unSplitPath(properties);
				if (!(await adapter.exists(path))) {
					deletes.push([path, 'delete']);
				}
			}),
		);

		if (deletes.length) {
			// A deletion whose Drive file is unknown (the ID mapping was lost, or the file was
			// already removed elsewhere) has nothing to delete remotely. Dropping it keeps the
			// push alive: aborting the whole push here silently discarded every pending
			// create/modify, so a single stale entry froze the vault forever.

			// Pair every queued deletion with the Drive ID that is supposed to hold it, and
			// never let the vault folder itself become a deletion target.
			const targets = deletes
				.map(([path]) => [path, pathsToIds[path]] as const)
				.filter(([, id]) => id !== plugin.settings.rootFolderId);

			// One Drive file can be referenced by more than one entry (a folder and a path that
			// was queued twice), and the batch endpoint only needs each ID once.
			const uniqueIds = [
				...new Set(
					targets
						.map(([, id]) => id)
						.filter((id): id is string => Boolean(id)),
				),
			];

			targets
				.filter(([, id]) => !id)
				.forEach(([path]) => {
					delete plugin.settings.operations[path];
					activityLogger.log(
						'delete',
						'Skipped deletion, file not found on Google Drive',
						path,
					);
				});

			const knownFiles = Object.keys(plugin.settings.driveIdToPath).length;
			let deletionAllowed = true;

			if (uniqueIds.length && isMassDeletion(uniqueIds.length, knownFiles)) {
				// A vault that merely looks emptier than it is (failed mount, interrupted
				// copy, fresh device that has not pulled yet, one deleted folder) must not
				// wipe the remote copy in the background.
				const deletingPaths = targets
					.filter(([, id]) => Boolean(id))
					.map(([path]) => path);

				if (skipConfirmation) {
					deletionAllowed = false;
					massDeletionBlocked = true;
					new Notice(
						`Google Drive sync blocked a bulk deletion: ${describeMassDeletion(
							uniqueIds.length,
							knownFiles,
						)}. The files stay on Drive and in the queue - use "Push to Google Drive" to review and confirm.`,
						12000,
					);
					activityLogger.log(
						'error',
						`Blocked bulk deletion of ${uniqueIds.length} file(s); manual push required`,
					);
				} else {
					deletionAllowed = await new Promise<boolean>((resolve) => {
						new ConfirmMassDeleteModal(
							plugin,
							deletingPaths,
							knownFiles,
							resolve,
						).open();
					});
					if (!deletionAllowed) {
						massDeletionBlocked = true;
						activityLogger.log(
							'info',
							`Bulk deletion of ${uniqueIds.length} file(s) cancelled by user`,
						);
					}
				}
			}

			if (uniqueIds.length && deletionAllowed) {
				const deleteRequest = await plugin.drive.batchDelete(uniqueIds);
				if (!deleteRequest) {
					new Notice('An error occurred deleting Google Drive files.');
					activityLogger.log(
						'error',
						'Failed to delete files on Google Drive',
					);
					return;
				}

				// Drop the ID mapping first: the file no longer exists on Drive, so any later
				// pull must not treat it as a remote file that is missing locally.
				uniqueIds.forEach((id) => delete plugin.settings.driveIdToPath[id]);

				// The operation is finished as soon as Drive confirms the deletion. Waiting for
				// the end of the push left `delete` entries behind (their ID mapping was already
				// gone) whenever a later step failed, which is how the stale entries appear.
				targets
					.filter(([, id]) => Boolean(id))
					.forEach(([path]) => {
						delete plugin.settings.operations[path];
						forgetSyncedHash(plugin.settings, path);
						activityLogger.log(
							'delete',
							plugin.settings.useDriveTrash !== false
								? 'Moved file to Google Drive trash'
								: 'Deleted file from Google Drive permanently',
							path,
						);
					});
			}

		}

		syncNotice.setMessage('Syncing (33%)');

		if (creates.length) {
			let completed = 0;
			const files = creates.map(([path]) =>
				vault.getAbstractFileByPath(path),
			);

			const folders = files.filter(
				(file): file is TFolder => file instanceof TFolder,
			);

			if (folders.length) {
				const batches = foldersToBatches(folders);

				for (const batch of batches) {
					await batchAsync(
						batch.map((folder) => async () => {
							const id = await plugin.drive.createFolder({
								name: folder.name,
								parent: folder.parent
									? pathsToIds[folder.parent.path]
									: undefined,
								properties: splitPath(folder.path),
								modifiedTime: new Date().toISOString(),
							});
							if (!id) {
								new Notice(
									'An error occurred creating Google Drive folders.',
								);
								return;
							}

							completed++;
							syncNotice.setMessage(
								getSyncMessage(33, 66, completed, files.length),
							);

							plugin.settings.driveIdToPath[id] = folder.path;
							pathsToIds[folder.path] = id;
							delete plugin.settings.operations[folder.path];
						}),
					);
				}
			}

			const notes = files.filter(
				(file): file is TFile => file instanceof TFile,
			);

			await batchAsync(
				notes.map((note) => async () => {
					let rawData = await vault.readBinary(note);
					// The base of the three-way reconciliation is always the plaintext, the
					// same value pull computes after decrypting the remote copy.
					const plainMd5 = computeMd5(rawData);
					if (
						plugin.settings.e2eeEnabled &&
						plugin.settings.e2eePassword &&
						!isEncrypted(rawData)
					) {
						rawData = await encryptData(rawData, plugin.settings.e2eePassword);
					}
					const id = await plugin.drive.uploadFile(
						new Blob([rawData]),
						note.name,
						note.parent ? pathsToIds[note.parent.path] : undefined,
						{
							properties: splitPath(note.path),
							modifiedTime: new Date().toISOString(),
						},
					);
					if (!id) {
						new Notice(
							'An error occurred creating Google Drive files.',
						);
						return;
					}

					completed++;
					syncNotice.setMessage(
						getSyncMessage(33, 66, completed, files.length),
					);

					plugin.settings.driveIdToPath[id] = note.path;
					rememberSyncedHash(plugin.settings, note.path, plainMd5);
					delete plugin.settings.operations[note.path];
					activityLogger.log('push', 'Uploaded new note to Google Drive', note.path);
				}),
			);
		}

		if (modifies.length) {
			let completed = 0;
			const files = modifies
				.map(([path]) => vault.getFileByPath(path))
				.filter((file): file is TFile => file instanceof TFile);

			const pathToId = Object.fromEntries(
				Object.entries(plugin.settings.driveIdToPath).map(([id, path]) => [
					path,
					id,
				]),
			);

			await batchAsync(
				files.map((file) => async () => {
					let rawData = await vault.readBinary(file);
					const plainMd5 = computeMd5(rawData);
					if (
						plugin.settings.e2eeEnabled &&
						plugin.settings.e2eePassword &&
						!isEncrypted(rawData)
					) {
						rawData = await encryptData(rawData, plugin.settings.e2eePassword);
					}
					const id = await plugin.drive.updateFile(
						pathToId[file.path] as string,
						new Blob([rawData]),
						{ modifiedTime: new Date().toISOString() },
					);
					if (!id) {
						new Notice(
							'An error occurred modifying Google Drive files.',
						);
						return;
					}

					completed++;
					rememberSyncedHash(plugin.settings, file.path, plainMd5);
					delete plugin.settings.operations[file.path];
					activityLogger.log('push', 'Updated note on Google Drive', file.path);
					syncNotice.setMessage(
						getSyncMessage(66, 99, completed, files.length),
					);
				}),
			);
		}

		const configFilesToSync = await plugin.drive.getConfigFilesToSync();

		const foldersToCreate = new Set<string>();
		configFilesToSync.forEach((path) => {
			const parts = path.split('/');
			for (let i = 1; i < parts.length; i++) {
				foldersToCreate.add(parts.slice(0, i).join('/'));
			}
		});

		foldersToCreate.forEach((folder) => {
			if (pathsToIds[folder]) foldersToCreate.delete(folder);
		});

		if (foldersToCreate.size) {
			const batches = foldersToBatches(Array.from(foldersToCreate));

			for (const batch of batches) {
				await batchAsync(
					batch.map((folder) => async () => {
						const id = await plugin.drive.createFolder({
							name: folder.split('/').pop() || '',
							parent: pathsToIds[
								folder.split('/').slice(0, -1).join('/')
							],
							properties: {
								...splitPath(folder),
								config: 'true',
							},
							modifiedTime: new Date().toISOString(),
						});
						if (!id) {
							new Notice(
								'An error occurred creating Google Drive folders.',
							);
							return;
						}

						plugin.settings.driveIdToPath[id] = folder;
						pathsToIds[folder] = id;
					}),
				);
			}
		}

		await batchAsync(
			configFilesToSync.map((path) => async () => {
				if (pathsToIds[path]) {
					await plugin.drive.updateFile(
						pathsToIds[path],
						new Blob([await adapter.readBinary(path)]),
						{ modifiedTime: new Date().toISOString() },
					);
					return;
				}

				const id = await plugin.drive.uploadFile(
					new Blob([await adapter.readBinary(path)]),
					fileNameFromPath(path),
					pathsToIds[path.split('/').slice(0, -1).join('/')],
					{
						properties: { ...splitPath(path), config: 'true' },
						modifiedTime: new Date().toISOString(),
					},
				);
				if (!id) {
					new Notice(
						'An error occurred creating Google Drive config files.',
					);
					return;
				}

				plugin.settings.driveIdToPath[id] = path;
				pathsToIds[path] = id;
			}),
		);

		// SECURITY NOTE: We deliberately DO NOT upload google-drive-sync-plus/data.json!
		// Settings contain sensitive OAuth tokens and device-local state.

		// Operations are removed one by one as their file is uploaded or deleted.
		// Anything still queued here failed during this run and is retried by the
		// next automatic push instead of being silently forgotten.

		if (!(await plugin.endSync(syncNotice, false))) return;

		const remainingOperations = Object.values(plugin.settings.operations);
		const onlyBlockedDeletions =
			massDeletionBlocked &&
			remainingOperations.length > 0 &&
			remainingOperations.every((op) => op === 'delete');

		if (onlyBlockedDeletions) {
			// Avoid looping auto-push every minute while waiting for manual confirmation.
			plugin.clearAutoPushTimer?.();
		} else if (remainingOperations.length) {
			plugin.resumeAutoPushIfNeeded();
		}

		activityLogger.log('info', 'Push synchronization completed successfully');
		new Notice('Sync complete!');
	} finally {
		if (plugin.syncing) plugin.abortSync(syncNotice);
	}
};
