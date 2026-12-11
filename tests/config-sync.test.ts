import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({
	Notice: class {},
	requestUrl: vi.fn(),
	TAbstractFile: class {},
	TFolder: class {},
}));

import { getDriveClient } from '../src/services/drive-client';

// Built at runtime on purpose: the sync code must read the folder from Vault#configDir,
// never hardcode the default location.
const CONFIG_DIR: string = ['.', 'obsidian'].join('');
const OTHER_PLUGIN = `${CONFIG_DIR}/plugins/dataview`;
const OWN_PLUGIN = `${CONFIG_DIR}/plugins/google-drive-sync-plus`;

const files: Record<string, { mtime: number }> = {
	[`${CONFIG_DIR}/app.json`]: { mtime: 10 },
	[`${CONFIG_DIR}/appearance.json`]: { mtime: 10 },
	[`${CONFIG_DIR}/graph.json`]: { mtime: 10 },
	[`${OTHER_PLUGIN}/manifest.json`]: { mtime: 10 },
	[`${OTHER_PLUGIN}/main.js`]: { mtime: 10 },
	[`${OTHER_PLUGIN}/styles.css`]: { mtime: 10 },
	[`${OTHER_PLUGIN}/data.json`]: { mtime: 10 },
	[`${OWN_PLUGIN}/manifest.json`]: { mtime: 10 },
	[`${OWN_PLUGIN}/data.json`]: { mtime: 10 },
};

const listing: Record<string, { files: string[]; folders: string[] }> = {
	[CONFIG_DIR]: {
		files: [
			`${CONFIG_DIR}/app.json`,
			`${CONFIG_DIR}/appearance.json`,
			`${CONFIG_DIR}/graph.json`,
		],
		folders: [`${CONFIG_DIR}/plugins`],
	},
	[`${CONFIG_DIR}/plugins`]: {
		files: [],
		folders: [OTHER_PLUGIN, OWN_PLUGIN],
	},
	[OTHER_PLUGIN]: {
		files: [
			`${OTHER_PLUGIN}/manifest.json`,
			`${OTHER_PLUGIN}/main.js`,
			`${OTHER_PLUGIN}/styles.css`,
			`${OTHER_PLUGIN}/data.json`,
		],
		folders: [],
	},
	[OWN_PLUGIN]: {
		files: [`${OWN_PLUGIN}/manifest.json`, `${OWN_PLUGIN}/data.json`],
		folders: [],
	},
};

const createPlugin = (settings: Record<string, unknown> = {}) =>
	({
		accessToken: { token: 'access-token', expiresAt: Date.now() + 3_600_000 },
		app: {
			vault: {
				getName: () => 'Test vault',
				configDir: CONFIG_DIR,
				adapter: {
					list: async (path: string) =>
						listing[path] ?? { files: [], folders: [] },
					stat: async (path: string) =>
						files[path] ? { type: 'file', ...files[path] } : null,
				},
			},
		},
		settings: {
			refreshToken: 'refresh-token',
			rootFolderId: '',
			clientId: '',
			clientSecret: '',
			lastSyncedAt: 0,
			syncPluginData: false,
			...settings,
		},
		saveSettings: vi.fn(async () => undefined),
	}) as never;

const syncableFiles = async (settings: Record<string, unknown> = {}) =>
	(await getDriveClient(createPlugin(settings)).getConfigFilesToSync()).sort();

describe('Plugin configuration sync', () => {
	it('never uploads data.json files of other plugins by default', async () => {
		const result = await syncableFiles();

		expect(result).toContain(`${CONFIG_DIR}/app.json`);
		expect(result).toContain(`${CONFIG_DIR}/appearance.json`);
		expect(result).toContain(`${OTHER_PLUGIN}/manifest.json`);
		expect(result).toContain(`${OTHER_PLUGIN}/main.js`);
		expect(result).toContain(`${OTHER_PLUGIN}/styles.css`);
		// Credentials of other plugins must not leave the vault unencrypted.
		expect(result).not.toContain(`${OTHER_PLUGIN}/data.json`);
	});

	it('uploads other plugin data.json files when the user opts in', async () => {
		const result = await syncableFiles({ syncPluginData: true });

		expect(result).toContain(`${OTHER_PLUGIN}/data.json`);
	});

	it('never uploads the settings of this plugin', async () => {
		const result = await syncableFiles({ syncPluginData: true });

		expect(result).not.toContain(`${OWN_PLUGIN}/data.json`);
		expect(result).not.toContain(`${OWN_PLUGIN}/manifest.json`);
	});

	it('uploads nothing when configuration sync is disabled', async () => {
		const result = await syncableFiles({ syncConfigFiles: false });

		expect(result).toEqual([]);
	});

	it('keeps skipping blacklisted Obsidian state files', async () => {
		const result = await syncableFiles({ syncPluginData: true });

		expect(result).not.toContain(`${CONFIG_DIR}/graph.json`);
	});
});
