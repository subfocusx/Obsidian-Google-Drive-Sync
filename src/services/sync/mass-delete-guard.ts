/**
 * Safety guard against pushing a large deletion to Google Drive.
 *
 * Deletions are mirrored from the local vault, so anything that makes the vault look
 * emptier than it is - a failed mount, an interrupted folder copy, a fresh device that has
 * not pulled yet, an accidental "delete folder" - turns into a bulk deletion on Drive.
 * The guard keeps that from happening silently: above the thresholds below the user has to
 * confirm the deletion (or run a manual push, when the deletion came from auto-push).
 * @module services/sync/mass-delete-guard
 */

import { MASS_DELETION_GUARD } from '../../constants';

/**
 * Tells whether a push is about to delete an unusually large part of the vault.
 *
 * Small vaults are still protected: the ratio alone would flag a two-file vault deleting
 * one note, so a minimum number of files must be reached as well.
 *
 * @param deleting - Number of files that are about to be deleted remotely.
 * @param known - Number of files currently mapped to Google Drive.
 * @returns True when the deletion must be confirmed by the user.
 */
export const isMassDeletion = (deleting: number, known: number): boolean => {
	if (deleting <= 0 || known <= 0) return false;
	return (
		deleting >= MASS_DELETION_GUARD.MIN_FILES &&
		deleting / known >= MASS_DELETION_GUARD.RATIO
	);
};

/**
 * Builds the user-facing warning text for a confirmation dialog.
 *
 * @param deleting - Number of files that are about to be deleted remotely.
 * @param known - Number of files currently mapped to Google Drive.
 * @returns Human-readable summary of the impact.
 */
export const describeMassDeletion = (deleting: number, known: number): string => {
	const percentage = known > 0 ? Math.round((deleting / known) * 100) : 0;
	return `${deleting} of ${known} synced files (${percentage}%)`;
};
