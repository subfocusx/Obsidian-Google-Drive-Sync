/**
 * Synchronization Pull service: downloads additions, updates, and deletions from Google Drive to Obsidian.
 * @module services/sync-pull
 */

import { Notice, TFile, TFolder } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import type { Change, FileMetadata } from '../types';
import {
	batchAsync,
	folderMimeType,
	foldersToBatches,
	getSyncMessage,
	isDownloadableFile,
	unSplitPath,
} from './drive-client';
import { refreshAccessToken } from './drive-agent';
import { areHashesEqual, computeMd5 } from './sync/hash-service';
import { resolveConflictCopy } from './sync/conflict-manager';
import { activityLogger } from './sync/activity-log-service';
import { isPathExcluded, parseExclusionPatterns } from './sync/exclusion';
import { decryptData, isEncrypted } from './crypto/crypto-service';

export const pull = async (
	t: ObsidianGoogleDrive,
	silenceNotices = false,
): Promise<boolean> => {
	let syncNotice: Notice | undefined = undefined;

	if (!silenceNotices) {
		if (t.syncing) return false;
		syncNotice = await t.startSync();
	}

	try {
		const { vault } = t.app;
		const adapter = vault.adapter;


		/**
		 * Tells whether a remote Drive entry belongs to the vault file tree.
		 *
		 * Entries without a `path` custom property are not vault files: the sync root folder
		 * only carries `vault` metadata, and files dropped straight into the Drive folder have
		 * no metadata at all. Because `unSplitPath` resolves both to an empty string, they used
		 * to be recorded as `driveIdToPath[rootId] = ''` and then queued as
		 * `operations[''] = 'delete'`, which made push try to delete the vault's root folder on
		 * Drive and fail with "An error occurred deleting Google Drive files."
		 */
		const isVaultEntry = ({ id, properties }: FileMetadata): boolean =>
			id !== t.settings.rootFolderId && unSplitPath(properties) !== '';


		// Exclusion patterns used to be honoured by the local vault event handlers only,
		// so excluded paths were still downloaded from Drive (and remote copies of them
		// could even be deleted when they were missing locally).
		const exclusionPatterns = parseExclusionPatterns(
			t.settings.excludedPatterns || '',
		);
		const isSyncedPath = (path: string): boolean =>
			!isPathExcluded(path, exclusionPatterns);


		if (!t.accessToken.token) {
			if (!(await refreshAccessToken(t))) {
				new Notice('Failed to refresh access token. Please re-authenticate.');
				t.abortSync(syncNotice);
				return false;
			}
		}

		// Everything that happens after this instant must be picked up by the next sync,
		// so the checkpoint can never overtake a remote change that was not downloaded.
		t.syncWindowStartedAt = Date.now();

		let remoteFiles = await t.drive.searchFiles({
			include: ['id', 'modifiedTime', 'properties', 'mimeType'],
			matches: [
				{
					modifiedTime: {
						gt: new Date(t.settings.lastSyncedAt).toISOString(),
					},
				},
			],
		});
		if (!remoteFiles) {
			new Notice('An error occurred fetching Google Drive files.');
			t.abortSync(syncNotice);
			return false;
		}
		const recentlyModified = remoteFiles
			.filter(isVaultEntry)
			.filter(({ properties }) => isSyncedPath(unSplitPath(properties)));

		const cloudSet = new Set(
			Object.values(t.settings.driveIdToPath).filter(
				(path) =>
					path !== '' &&
					isSyncedPath(path) &&
					!path.startsWith(vault.configDir + '/') &&
					path !== vault.configDir,
			),
		);

		const localSet = new Set(
			vault
				.getAllLoadedFiles()
				.map((file) => file.path)
				.filter((path) => path !== '/' && isSyncedPath(path)),
		);

		cloudSet.forEach((path) => {
			if (!localSet.has(path)) {
				t.settings.operations[path] = 'delete';
			}
		});

		for (const path in t.settings.operations) {
			if (!path) {
				// Legacy state written before empty paths were filtered out.
				delete t.settings.operations[path];
				continue;
			}

			if (!isSyncedPath(path)) {
				// Excluded paths must never be queued for upload.
				delete t.settings.operations[path];
				continue;
			}

			if (
				path === vault.configDir ||
				path.startsWith(vault.configDir + '/')
			) {
				continue;
			}

			const operation = t.settings.operations[path];
			const existsLocally = localSet.has(path);

			if (operation === 'delete' && existsLocally) {
				t.settings.operations[path] = 'modify';
			} else if (operation === 'create' && !existsLocally) {
				delete t.settings.operations[path];
			} else if (operation === 'modify' && !existsLocally) {
				t.settings.operations[path] = 'delete';
			}
		}

		recentlyModified.forEach(({ properties }) =>
			cloudSet.add(unSplitPath(properties)),
		);

		localSet.forEach((path) => {
			if (!cloudSet.has(path)) {
				t.settings.operations[path] = 'create';
			}
		});

		const feed = await t.drive.getChanges(t.settings.changesToken);
		if (!feed) {
			new Notice('An error occurred fetching Google Drive changes.');
			t.abortSync(syncNotice);
			return false;
		}
		if (feed.newStartPageToken) {
			// Resume exactly where this read stopped, even if the sync fails later.
			t.pendingChangesToken = feed.newStartPageToken;
		}
		const changes = feed.changes;

		/**
		 * A file removed from the Drive web UI is only moved to the trash, which the
		 * changes feed reports as `removed: false` with `file.trashed: true`. Such files
		 * are excluded from `searchFiles`, so ignoring the flag left the local copy in
		 * place forever - and later local edits were pushed back into the trash, where
		 * they are invisible.
		 */
		const isRemoteDeletion = ({ removed, file }: Change): boolean =>
			removed || file?.trashed === true;

		const removedPaths = Object.fromEntries(
			changes
				.filter(isRemoteDeletion)
				.map(({ fileId }) => [fileId, t.settings.driveIdToPath[fileId]]),
		);

		const deletions = changes
			.filter(isRemoteDeletion)
			.map(({ fileId }) => {
				const path = t.settings.driveIdToPath[fileId];
				if (!path) return undefined;
				delete t.settings.driveIdToPath[fileId];

				const file = vault.getAbstractFileByPath(path);

				if (!file && t.settings.operations[path] === 'delete') {
					delete t.settings.operations[path];
					return undefined;
				}
				return file;
			});

		if (!recentlyModified.length && !deletions.length) {
			if (silenceNotices) return true;
			const ended = await t.endSync(syncNotice);
			if (ended) new Notice("You're up to date!");
			return ended;
		}

		const pathToId = Object.fromEntries(
			Object.entries(t.settings.driveIdToPath)
				.filter(([, path]) => path !== '')
				.map(([id, path]) => [path, id]),
		);

		const updateMap = () => {
			recentlyModified.forEach(({ id, properties }) => {
				pathToId[unSplitPath(properties)] = id;
			});
			t.settings.driveIdToPath = Object.fromEntries(
				Object.entries(pathToId).map(([path, id]) => [id, path]),
			);
		};

		updateMap();

		const deleteFiles = async () => {
			const deletedFiles = deletions
				.filter((file): file is TFile => file instanceof TFile)
				.filter((file: TFile) => {
					if (t.settings.operations[file.path] === 'modify') {
						if (!pathToId[file.path]) {
							t.settings.operations[file.path] = 'create';
						}
						return false;
					}
					return true;
				});

			const deletionPaths = deletions.map((file) => file?.path);

			const deletedFolders = deletions
				.filter((folder): folder is TFolder => folder instanceof TFolder)
				.filter((folder: TFolder) => {
					// The folder still exists on Drive (it was recreated there), keep it.
					if (pathToId[folder.path]) return false;

					const hasSurvivingChildren = folder.children.some(
						({ path }) => !deletionPaths.includes(path),
					);
					if (hasSurvivingChildren) {
						// Local-only content lives inside: removing the folder would
						// discard files that were never uploaded. Keep the folder and
						// re-create it on Drive so the surviving notes have a parent.
						t.settings.operations[folder.path] = 'create';
						return false;
					}

					// Everything it contained was deleted remotely too, so the folder
					// goes away locally. It must not be queued for re-creation either:
					// that would resurrect it on Drive on the next push.
					return true;
				});

			await t.drive.deleteFilesMinimumOperations([
				...deletedFolders,
				...deletedFiles,
			]);
		};

		await deleteFiles();
		syncNotice?.setMessage('Syncing (33%)');

		const upsertFiles = async () => {
			const newFolders = recentlyModified.filter(
				({ mimeType }) => mimeType === folderMimeType,
			);

			if (newFolders.length) {
				const batches = foldersToBatches(
					newFolders.map(({ properties }) => unSplitPath(properties)),
				);

				for (const batch of batches) {
					await Promise.all(
						batch.map(async (folder) => {
							delete t.settings.operations[folder];
							if (
								vault.getFolderByPath(folder) ||
								(await adapter.exists(folder))
							) {
								return;
							}
							return t.createFolder(folder);
						}),
					);
				}
			}

			let completed = 0;
			const newNotes = recentlyModified.filter(
				({ mimeType }) => isDownloadableFile(mimeType),
			);

			const skippedDocs = recentlyModified.filter(
				({ mimeType }) =>
					mimeType !== folderMimeType && !isDownloadableFile(mimeType),
			);
			for (const doc of skippedDocs) {
				const docPath = unSplitPath(doc.properties);
				activityLogger.log(
					'info',
					'Skipped Google Workspace file (cannot be downloaded as binary)',
					docPath,
				);
			}

			await batchAsync(
				newNotes.map((file: FileMetadata) => async () => {
					const path = unSplitPath(file.properties);
					// `adapter.exists()` is also true for folders, which cannot be compared
					// with a file payload; only treat real files as a local counterpart.
					const localFile =
						vault.getFileByPath(path) ||
						(await adapter.stat(path))?.type === 'file';
					const operation = t.settings.operations[path];

					completed++;

					if (localFile && operation === 'create') {
						// The file exists on both sides, so the local copy is not necessarily the
						// winner: assuming it is overwrites the remote version without any trace,
						// which happens on every device that creates the same daily note. Fall
						// through to the regular conflict handling below instead.
						t.settings.operations[path] = 'modify';
					}

					let content = await t.drive
						.getFile(file.id)
						.arrayBuffer();

					if (isEncrypted(content)) {
						if (!t.settings.e2eePassword) {
							new Notice(`E2EE password required to decrypt ${path}.`, 6000);
							activityLogger.log('error', `Cannot decrypt ${path}: missing E2EE password`);
							return;
						}
						try {
							content = await decryptData(content, t.settings.e2eePassword);
						} catch {
							new Notice(`E2EE decryption failed for ${path}. Invalid password?`, 6000);
							activityLogger.log('error', `Decryption failed for ${path}: invalid password or corrupted data`);
							return;
						}
					}

					if (
						localFile &&
						t.settings.operations[path] === 'modify'
					) {
						let localContent: ArrayBuffer | undefined = undefined;
						try {
							if (localFile instanceof TFile) {
								localContent = await vault.readBinary(localFile);
							} else {
								localContent = await adapter.readBinary(path);
							}
						} catch (readErr) {
							console.warn(`Could not read local file for hash comparison: ${path}`, readErr);
						}

						if (localContent) {
							// If local content was stored encrypted (e.g. from manual Drive download),
							// decrypt local content first before hash comparison
							let localDecrypted = localContent;
							let wasLocalEncrypted = false;
							if (isEncrypted(localContent) && t.settings.e2eePassword) {
								try {
									localDecrypted = await decryptData(
										localContent,
										t.settings.e2eePassword,
									);
									wasLocalEncrypted = true;
								} catch {
									// Ignore decryption error, fallback to raw comparison
								}
							}

							const localMd5 = computeMd5(localDecrypted);
							const remoteMd5 = computeMd5(content);
							if (areHashesEqual(localMd5, remoteMd5)) {
								delete t.settings.operations[path];
								// If the local file on disk was encrypted, write the decrypted plaintext now
								if (wasLocalEncrypted && localFile instanceof TFile) {
									await t.modifyFile(localFile, content, file.modifiedTime);
								}
								return;
							}
						}

						// Non-destructive conflict resolution: keep local file intact, write remote conflict copy
						await resolveConflictCopy(t, path, content, file.modifiedTime);
						return;
					}

					syncNotice?.setMessage(
						getSyncMessage(33, 100, completed, newNotes.length),
					);

					if (localFile instanceof TFile) {
						activityLogger.log('pull', 'Updated note from Google Drive', path);
						return t.modifyFile(
							localFile,
							content,
							file.modifiedTime,
						);
					}

					activityLogger.log('pull', 'Downloaded new file from Google Drive', path);
					return t.upsertFile(path, content, file.modifiedTime);
				}),
			);
		};

		await upsertFiles();

		const deleteConfigs = async () => {
			const configDeletions = await Promise.all(
				changes
					.filter(({ removed }) => removed)
					.map(async ({ fileId }) => {
						const path = removedPaths[fileId];
						if (
							!path ||
							path.includes('plugins/google-drive-sync-plus') ||
							vault.getAbstractFileByPath(path)
						) {
							return undefined;
						}
						const stat = await adapter.stat(path);
						if (!stat) return undefined;
						return { path, type: stat.type };
					}),
			);

			let configDeletionsFiltered = configDeletions.filter(Boolean) as {
				path: string;
				type: 'file' | 'folder';
			}[];

			const trashMethod = typeof (vault as unknown as { getConfig?: (key: string) => string }).getConfig === 'function'
				? (vault as unknown as { getConfig: (key: string) => string }).getConfig('trashOption')
				: 'local';

			if (trashMethod === 'local' || trashMethod === 'system') {
				const deletionMethod =
					trashMethod === 'local'
						? adapter.trashLocal.bind(adapter)
						: adapter.trashSystem.bind(adapter);

				const folders = configDeletionsFiltered.filter(
					(file) => file.type === 'folder',
				);

				if (folders.length) {
					const maxDepth = Math.max(
						...folders.map(({ path }) => path.split('/').length),
					);

					for (let depth = 1; depth <= maxDepth; depth++) {
						const foldersToDelete = configDeletionsFiltered.filter(
							(file) =>
								file.type === 'folder' &&
								file.path.split('/').length === depth,
						);
						await Promise.all(
							foldersToDelete.map(({ path }) =>
								deletionMethod(path),
							),
						);
						foldersToDelete.forEach(
							(folder) =>
								(configDeletionsFiltered =
									configDeletionsFiltered.filter(
										({ path }) =>
											!path.startsWith(
												folder.path + '/',
											) && path !== folder.path,
									)),
						);
					}
				}

				await Promise.all(
					configDeletionsFiltered.map(({ path }) =>
						deletionMethod(path),
					),
				);
				return;
			}

			const deletedFiles = configDeletionsFiltered.filter(
				(file) => file.type === 'file',
			);
			await Promise.all(
				deletedFiles.map(({ path }) => adapter.remove(path)),
			);

			const deletedFolders = configDeletionsFiltered.filter(
				(file) => file.type === 'folder',
			);
			const batches = foldersToBatches(
				deletedFolders.map(({ path }) => path),
			);
			batches.reverse();

			for (const batch of batches) {
				await Promise.all(
					batch.map(async (folder) => {
						const list = await adapter.list(folder);
						if (list.files.length + list.folders.length) return;
						void adapter.rmdir(folder, false);
					}),
				);
			}
		};

		await deleteConfigs();

		if (silenceNotices) return true;

		const ended = await t.endSync(syncNotice);
		if (ended) {
			activityLogger.log('info', 'Pull synchronization completed successfully');
			new Notice('Files have been synced from Google Drive!');
		}
		return ended;
	} catch (error) {
		t.abortSync(syncNotice);
		activityLogger.log(
			'error',
			`Pull failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		new Notice('Sync failed unexpectedly. Please try again.');
		console.error('Google Drive pull failed', error);
		return false;
	}
};
