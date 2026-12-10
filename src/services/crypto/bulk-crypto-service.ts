/**
 * Bulk cryptographic service for decrypting local vault files.
 * Scans the vault for files encrypted with GDS_ENC_V1 and restores them to plaintext.
 * @module services/crypto/bulk-crypto-service
 */

import { Notice } from 'obsidian';
import type ObsidianGoogleDrive from '../../main';
import { decryptData, isEncrypted } from './crypto-service';
import { activityLogger } from '../sync/activity-log-service';
import { TIMINGS } from '../../constants';
import { batchAsync } from '../../utils/batch';

/**
 * How many files are decrypted at the same time.
 *
 * Key derivation (100 000 PBKDF2 iterations) dominates the runtime of a full-vault
 * decryption, and Web Crypto runs it off the main thread, so a small amount of parallelism
 * shortens the operation noticeably without freezing the UI on mobile.
 */
const DECRYPT_CONCURRENCY = 4;

/**
 * Result metrics for a bulk vault decryption operation.
 */
export interface BulkDecryptionResult {
	/** Total count of encrypted files successfully decrypted */
	decrypted: number;
	/** Count of encrypted files that failed to decrypt */
	failed: number;
	/** Total count of files scanned */
	scanned: number;
}

/**
 * Scans all files in the local Obsidian vault and decrypts any that contain GDS_ENC_V1 headers.
 * Restores them in place as local plaintext markdown notes or binary files.
 *
 * @param plugin - Plugin instance.
 * @param silent - Whether to suppress UI notices for quiet background checks.
 * @returns Object with counts of decrypted, failed, and scanned files.
 */
export const decryptAllLocalFiles = async (
	plugin: ObsidianGoogleDrive,
	silent = false,
): Promise<BulkDecryptionResult> => {
	const password = plugin.settings.e2eePassword?.trim();
	if (!password) {
		if (!silent) {
			new Notice(
				'Please configure your encryption password in settings first.',
				TIMINGS.NOTICE_SHORT_MS,
			);
		}
		return { decrypted: 0, failed: 0, scanned: 0 };
	}

	const files = plugin.app.vault.getFiles();
	let decrypted = 0;
	let failed = 0;

	await batchAsync(
		files.map((file) => async () => {
			try {
				const buffer = await plugin.app.vault.readBinary(file);
				if (isEncrypted(buffer)) {
					const plaintext = await decryptData(buffer, password);
					await plugin.modifyFile(file, plaintext);
					decrypted++;
					activityLogger.log('info', `Decrypted local file: ${file.path}`);
				}
			} catch (error) {
				failed++;
				console.error(`Failed to decrypt file: ${file.path}`, error);
				activityLogger.log('error', `Failed to decrypt local file: ${file.path}`);
			}
		}),
		DECRYPT_CONCURRENCY,
	);

	if (!silent) {
		if (decrypted > 0) {
			new Notice(
				`Successfully decrypted ${decrypted} file(s) in your vault.`,
				TIMINGS.NOTICE_LONG_MS,
			);
		} else if (failed > 0) {
			new Notice(
				`Failed to decrypt ${failed} file(s). Please verify your encryption password.`,
				TIMINGS.NOTICE_LONG_MS,
			);
		} else {
			new Notice(
				'No encrypted files found in vault.',
				TIMINGS.NOTICE_SHORT_MS,
			);
		}
	}

	return { decrypted, failed, scanned: files.length };
};
