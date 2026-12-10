/**
 * Confirmation dialog shown when a push would delete a large part of the vault on Drive.
 * @module ui/confirm-mass-delete-modal
 */

import { Modal, Setting } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import { describeMassDeletion } from '../services/sync/mass-delete-guard';

/** Number of paths listed in the dialog before the list is truncated. */
const MAX_LISTED_PATHS = 25;

/**
 * Modal that explains the scope of a bulk deletion and asks for explicit confirmation.
 */
export class ConfirmMassDeleteModal extends Modal {
	private proceed: (res: boolean) => void;
	private settled = false;

	/**
	 * Creates a new ConfirmMassDeleteModal.
	 *
	 * @param plugin - Plugin instance.
	 * @param paths - Paths that are about to be deleted from Google Drive.
	 * @param known - Number of files currently mapped to Google Drive.
	 * @param proceed - Resolution callback receiving true to delete, false to keep the queue.
	 */
	constructor(
		plugin: ObsidianGoogleDrive,
		paths: string[],
		known: number,
		proceed: (res: boolean) => void,
	) {
		super(plugin.app);
		this.proceed = proceed;

		this.setTitle('Confirm bulk deletion');
		this.contentEl.createEl('p').setText(
			`This push would delete ${describeMassDeletion(paths.length, known)} from Google Drive:`,
		);

		const container = this.contentEl.createDiv();
		paths.slice(0, MAX_LISTED_PATHS).forEach((path) => {
			container.createEl('p').createSpan().setText(path);
		});
		if (paths.length > MAX_LISTED_PATHS) {
			container
				.createEl('p')
				.createSpan()
				.setText(`… and ${paths.length - MAX_LISTED_PATHS} more`);
		}

		const useDriveTrash = plugin.settings?.useDriveTrash !== false;
		this.contentEl.createEl('p').setText(
			useDriveTrash
				? 'Deleted files are moved to the Google Drive trash and stay recoverable for 30 days.'
				: 'Google Drive trash is disabled in settings. Deleted files will be permanently removed from Google Drive and cannot be recovered.',
		);

		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Keep files').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Delete on drive')
					.setCta()
					.onClick(() => {
						this.settled = true;
						this.proceed(true);
						this.close();
					}),
			);
	}

	override onClose(): void {
		if (!this.settled) this.proceed(false);
	}
}
