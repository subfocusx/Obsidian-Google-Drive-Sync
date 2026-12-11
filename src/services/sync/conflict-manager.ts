/**
 * Non-destructive conflict resolution manager.
 * Preserves local and remote changes by generating timestamped conflict copy files.
 * @module services/sync/conflict-manager
 */

import { Notice } from 'obsidian';
import type ObsidianGoogleDrive from '../../main';
import { computeMd5 } from './hash-service';
import { activityLogger } from './activity-log-service';

/**
 * Matches the ` (Conflict YYYY-MM-DD HHMMSS)` marker inserted by {@link formatConflictPath},
 * capturing the original extension so the marker can be stripped without losing it.
 */
const CONFLICT_COPY_SUFFIX = / \(Conflict \d{4}-\d{2}-\d{2} \d{6}\)(\.[^/.]+)?$/;

/**
 * Generates a timestamped conflict file path.
 * Example: "Notes/Meeting.md" -> "Notes/Meeting (Conflict 2026-11-26 142015).md"
 *
 * @param originalPath - The relative path of the conflicting file.
 * @param date - The date to use for formatting (defaults to now).
 * @returns Formatted conflict file path.
 */
export const formatConflictPath = (
	originalPath: string,
	date: Date = new Date(),
): string => {
	const lastSlash = originalPath.lastIndexOf('/');
	const dir = lastSlash === -1 ? '' : originalPath.slice(0, lastSlash + 1);
	const filename = lastSlash === -1 ? originalPath : originalPath.slice(lastSlash + 1);

	const lastDot = filename.lastIndexOf('.');
	const name = lastDot === -1 ? filename : filename.slice(0, lastDot);
	const ext = lastDot === -1 ? '' : filename.slice(lastDot);

	const pad = (n: number) => String(n).padStart(2, '0');
	const year = date.getFullYear();
	const month = pad(date.getMonth() + 1);
	const day = pad(date.getDate());
	const hours = pad(date.getHours());
	const mins = pad(date.getMinutes());
	const secs = pad(date.getSeconds());

	const timestamp = `${year}-${month}-${day} ${hours}${mins}${secs}`;
	return `${dir}${name} (Conflict ${timestamp})${ext}`;
};

/**
 * Looks for an already existing conflict copy of the same note that holds exactly the
 * given remote content.
 *
 * @param plugin - Plugin instance.
 * @param originalPath - Relative path of the conflicting file.
 * @param remoteContent - Binary content downloaded from Google Drive.
 * @returns Path of an identical conflict copy, or undefined when none matches.
 */
export const findIdenticalConflictCopy = async (
	plugin: ObsidianGoogleDrive,
	originalPath: string,
	remoteContent: ArrayBuffer,
): Promise<string | undefined> => {
	const files = plugin.app?.vault?.getFiles?.() ?? [];
	const lastSlash = originalPath.lastIndexOf('/');
	const dir = lastSlash === -1 ? '' : originalPath.slice(0, lastSlash);
	const filename = lastSlash === -1 ? originalPath : originalPath.slice(lastSlash + 1);
	const remoteHash = computeMd5(remoteContent);

	// Only copies sitting next to the original file and carrying its exact name are
	// candidates; everything else in the vault is irrelevant to this conflict.
	for (const file of files) {
		const parentPath = file.parent?.path === '/' ? '' : (file.parent?.path ?? '');
		if (parentPath !== dir) continue;
		if (!CONFLICT_COPY_SUFFIX.test(file.name)) continue;
		if (file.name.replace(CONFLICT_COPY_SUFFIX, '$1') !== filename) continue;

		// Size check first: reading and hashing every copy is the expensive part.
		if (file.stat?.size !== remoteContent.byteLength) continue;

		const existing = await plugin.app.vault.readBinary(file);
		if (computeMd5(existing) === remoteHash) return file.path;
	}

	return undefined;
};

/**
 * Resolves a file conflict by keeping the local file as-is and writing
 * the competing remote content to a newly generated conflict file.
 *
 * @param plugin - Plugin instance.
 * @param originalPath - Relative path of the original conflicting file.
 * @param remoteContent - Binary content downloaded from Google Drive.
 * @param remoteModifiedTime - Optional modification time of the remote version.
 * @returns The relative path of the created conflict copy.
 */
export const resolveConflictCopy = async (
	plugin: ObsidianGoogleDrive,
	originalPath: string,
	remoteContent: ArrayBuffer,
	remoteModifiedTime?: string | number | Date,
): Promise<string> =>
	preserveConflictContent(plugin, originalPath, remoteContent, remoteModifiedTime, 'remote');

/**
 * Preserves the local version of a note in a conflict copy.
 *
 * Used when Drive holds the newer version and becomes the note again: the local edits are
 * not dropped, they move into the timestamped copy next to the note instead of overwriting
 * the newer remote content.
 *
 * @param plugin - Plugin instance.
 * @param originalPath - Relative path of the original conflicting file.
 * @param localContent - Current local (plaintext) content.
 * @param localModifiedTime - Optional modification time of the local version.
 * @returns The relative path of the created conflict copy.
 */
export const resolveLocalConflictCopy = async (
	plugin: ObsidianGoogleDrive,
	originalPath: string,
	localContent: ArrayBuffer,
	localModifiedTime?: string | number | Date,
): Promise<string> =>
	preserveConflictContent(plugin, originalPath, localContent, localModifiedTime, 'local');

/**
 * Writes a competing version of a note to a timestamped conflict copy.
 *
 * @param plugin - Plugin instance.
 * @param originalPath - Relative path of the original conflicting file.
 * @param content - Content to preserve in the copy.
 * @param modifiedTime - Optional modification time to apply to the copy.
 * @param origin - Which side the preserved content came from, used in the log/notice text.
 * @returns The relative path of the created (or reused) conflict copy.
 */
const preserveConflictContent = async (
	plugin: ObsidianGoogleDrive,
	originalPath: string,
	content: ArrayBuffer,
	modifiedTime: string | number | Date | undefined,
	origin: 'remote' | 'local',
): Promise<string> => {
	// The conflicting remote version does not change between two syncs, so re-running pull
	// used to duplicate the same untouched copy over and over (one file per sync, with the
	// same text). Reuse the copy that already holds this content instead; a copy holding a
	// different remote version is left alone and a new one is written below.
	const existingCopy = await findIdenticalConflictCopy(
		plugin,
		originalPath,
		content,
	);
	if (existingCopy) {
		activityLogger.log(
			'conflict',
			`Conflict copy already saved as "${existingCopy}"`,
			originalPath,
		);
		return existingCopy;
	}

	const conflictPath = formatConflictPath(originalPath);
	await plugin.createFile(conflictPath, content, modifiedTime);

	const filename = originalPath.split('/').pop() || originalPath;
	const conflictFilename = conflictPath.split('/').pop() || conflictPath;

	new Notice(
		`Conflict detected on "${filename}". ${origin === 'remote' ? 'Remote' : 'Local'} version saved as "${conflictFilename}".`,
		8000,
	);
	activityLogger.log(
		'conflict',
		`Conflict copy created from the ${origin} version: "${conflictFilename}"`,
		originalPath,
	);
	console.warn(`[Sync Conflict] Conflict copy created for ${originalPath} -> ${conflictPath}`);

	return conflictPath;
};
