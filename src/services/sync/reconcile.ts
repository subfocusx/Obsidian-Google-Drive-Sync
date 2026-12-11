/**
 * Three-way reconciliation of a single note between the local vault, Google Drive, and the
 * content that was last synchronized on both sides (the "base").
 *
 * The sync engine used to compare only the vault and Drive. Without the base it cannot tell
 * "Drive changed, the vault did not" from "both sides changed", so every pull where the file
 * had a pending local operation and the contents differed was treated as a conflict. A note
 * that legitimately changed only on one device therefore produced a conflict copy on every
 * sync, and the following push uploaded the stale local version over the newer Drive one.
 * Keeping the hash of the last synchronized content makes the three cases distinguishable.
 * @module services/sync/reconcile
 */

import type { PluginSettings } from '../../types';
import { areHashesEqual } from './hash-service';

/**
 * Outcome of comparing the vault, Drive, and the last synchronized content.
 *
 * - `unchanged`: both sides hold the same bytes, nothing to do.
 * - `remote-wins`: only Drive changed, the vault copy can be overwritten safely.
 * - `local-wins`: only the vault changed, the local copy has to be uploaded.
 * - `conflict`: both sides changed (or there is no history yet), keep every version.
 */
export type SyncDecision = 'unchanged' | 'remote-wins' | 'local-wins' | 'conflict';

/**
 * Content fingerprints used to decide what happened to a note since the last sync.
 */
export interface SyncSnapshot {
	/** MD5 of the local plaintext, undefined when the vault has no counterpart. */
	localHash?: string;
	/** MD5 of the remote plaintext. */
	remoteHash: string;
	/** MD5 of the content that was last synchronized, undefined before the first sync. */
	baseHash?: string;
}

/**
 * Decides how a note has to be reconciled.
 *
 * @param snapshot - Local, remote, and last synchronized content hashes.
 * @returns What the sync engine should do with the note.
 */
export const decideSync = ({
	localHash,
	remoteHash,
	baseHash,
}: SyncSnapshot): SyncDecision => {
	// A new remote file (or a local counterpart that cannot be read) is always downloaded:
	// there is nothing local that could be overwritten.
	if (localHash === undefined) return 'remote-wins';

	if (areHashesEqual(localHash, remoteHash)) return 'unchanged';

	// Nothing was synchronized before this pull, so both sides are equally unknown and both
	// versions have to survive.
	if (!baseHash) return 'conflict';

	// Only Drive moved: the vault still holds exactly the content that was synced last time.
	if (areHashesEqual(localHash, baseHash)) return 'remote-wins';

	// Only the vault moved: Drive still holds the last synchronized content.
	if (areHashesEqual(remoteHash, baseHash)) return 'local-wins';

	return 'conflict';
};

/**
 * Reads the hash of the last synchronized content for a path.
 *
 * @param settings - Plugin settings.
 * @param path - Relative vault path.
 * @returns Stored hash, or undefined when the path was never synchronized.
 */
export const getSyncedHash = (
	settings: PluginSettings,
	path: string,
): string | undefined => settings.syncedHashes?.[path];

/**
 * Records the content that is now synchronized on both sides.
 *
 * @param settings - Plugin settings.
 * @param path - Relative vault path.
 * @param hash - MD5 of the synchronized plaintext.
 */
export const rememberSyncedHash = (
	settings: PluginSettings,
	path: string,
	hash: string,
): void => {
	if (!path || !hash) return;
	settings.syncedHashes ??= {};
	settings.syncedHashes[path] = hash;
};

/**
 * Forgets the synchronized content of a path that no longer exists.
 *
 * @param settings - Plugin settings.
 * @param path - Relative vault path.
 */
export const forgetSyncedHash = (
	settings: PluginSettings,
	path: string,
): void => {
	if (!settings.syncedHashes) return;
	delete settings.syncedHashes[path];
};

/**
 * Moves the synchronized content of a renamed path.
 *
 * @param settings - Plugin settings.
 * @param from - Previous relative vault path.
 * @param to - New relative vault path.
 */
export const moveSyncedHash = (
	settings: PluginSettings,
	from: string,
	to: string,
): void => {
	const hash = getSyncedHash(settings, from);
	if (!hash) return;
	forgetSyncedHash(settings, from);
	rememberSyncedHash(settings, to, hash);
};
