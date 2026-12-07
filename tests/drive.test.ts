import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestUrl = vi.hoisted(() => vi.fn());

vi.mock('obsidian', () => ({
	Notice: class {},
	requestUrl,
	TAbstractFile: class {},
	TFolder: class {},
}));

import { getDriveClient } from '../src/services/drive-client';
import { splitPath, unSplitPath } from '../src/utils/path-utils';

const createPlugin = () =>
	({
		accessToken: {
			token: 'access-token',
			expiresAt: Date.now() + 3_600_000,
		},
		app: { vault: { getName: () => 'Test vault' } },
		settings: { refreshToken: 'refresh-token', rootFolderId: '' },
		saveSettings: vi.fn(async () => undefined),
	}) as never;

describe('Drive path properties', () => {
	it('round-trips paths longer than a Drive property value', () => {
		const path = `${'folder/'.repeat(20)}note.md`;

		expect(unSplitPath(splitPath(path))).toBe(path);
		expect(
			Object.values(splitPath(path)).every((part) => part.length <= 100),
		).toBe(true);
	});

	it('splits Unicode paths by UTF-8 byte length', () => {
		const path = `${'资料/😀/'.repeat(20)}笔记.md`;
		const properties = splitPath(path);
		const encoder = new TextEncoder();

		expect(unSplitPath(properties)).toBe(path);
		expect(Object.keys(properties).length).toBeGreaterThan(1);
		expect(
			Object.values(properties).every(
				(part) => encoder.encode(part).length <= 100,
			),
		).toBe(true);
	});
});

describe('Drive batch deletion', () => {
	beforeEach(() => {
		requestUrl.mockReset();
		requestUrl.mockImplementation(
			async ({ body }: { body?: string | ArrayBuffer }) => {
				const requestBody = typeof body === 'string' ? body : '';
				const requestCount =
					requestBody.match(/^(?:DELETE|PATCH) /gm)?.length ?? 0;
				return {
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: {},
					text: Array.from(
						{ length: requestCount },
						() => 'HTTP/1.1 204 No Content',
					).join('\r\n'),
				};
			},
		);
	});

	it('sends raw multipart/mixed requests instead of FormData', async () => {
		const drive = getDriveClient(createPlugin());

		await expect(drive.batchDelete(['file-1', 'file-2'])).resolves.toBe(
			true,
		);

		const request = requestUrl.mock.calls[0]?.[0] as {
			body: string;
			headers: Record<string, string>;
		};
		const boundary = request.headers['Content-Type']?.split('boundary=')[1];

		expect(boundary).toBeTruthy();
		expect(request.body).toContain(`--${boundary}`);
		expect(request.body).toContain('Content-Type: application/http');
		expect(request.body).toContain(
			'PATCH /drive/v3/files/file-1 HTTP/1.1',
		);
		expect(request.body).not.toContain('Content-Disposition: form-data');
		expect(request.body).toMatch(new RegExp(`--${boundary}--\\r\\n$`));
	});

	it('moves deleted files to the Drive trash by default', async () => {
		const drive = getDriveClient(createPlugin());

		await expect(drive.batchDelete(['file-1'])).resolves.toBe(true);

		const request = requestUrl.mock.calls[0]?.[0] as { body: string };
		expect(request.body).toContain('PATCH /drive/v3/files/file-1 HTTP/1.1');
		expect(request.body).toContain('Content-Type: application/json');
		expect(request.body).toContain('{"trashed":true}');
		// A permanent DELETE bypasses the Drive trash and cannot be undone.
		expect(request.body).not.toContain('DELETE /drive/v3/files/file-1');
	});

	it('deletes permanently when the trash is disabled', async () => {
		const plugin = createPlugin() as {
			settings: { useDriveTrash: boolean };
		};
		plugin.settings.useDriveTrash = false;
		const drive = getDriveClient(plugin as never);

		await expect(drive.batchDelete(['file-1'])).resolves.toBe(true);

		const request = requestUrl.mock.calls[0]?.[0] as { body: string };
		expect(request.body).toContain('DELETE /drive/v3/files/file-1 HTTP/1.1');
		expect(request.body).not.toContain('trashed');
	});

	it('splits more than 100 deletions into multiple requests', async () => {
		const drive = getDriveClient(createPlugin());
		const ids = Array.from({ length: 101 }, (_, index) => `file-${index}`);

		await expect(drive.batchDelete(ids)).resolves.toBe(true);

		const firstRequest = requestUrl.mock.calls[0]?.[0] as
			| { body?: unknown }
			| undefined;
		const secondRequest = requestUrl.mock.calls[1]?.[0] as
			| { body?: unknown }
			| undefined;
		const firstBody =
			typeof firstRequest?.body === 'string' ? firstRequest.body : '';
		const secondBody =
			typeof secondRequest?.body === 'string' ? secondRequest.body : '';

		expect(requestUrl).toHaveBeenCalledTimes(2);
		expect(firstBody.match(/^PATCH /gm)).toHaveLength(100);
		expect(secondBody.match(/^PATCH /gm)).toHaveLength(1);
	});

	it('never deletes the vault root folder on Google Drive', async () => {
		const plugin = createPlugin() as {
			settings: { rootFolderId: string };
		};
		plugin.settings.rootFolderId = 'root-id';
		const drive = getDriveClient(plugin as never);

		await expect(drive.batchDelete(['root-id'])).resolves.toBe(true);
		await expect(
			drive.batchDelete(['root-id', '', 'file-1']),
		).resolves.toBe(true);

		expect(requestUrl).toHaveBeenCalledOnce();
		const request = requestUrl.mock.calls[0]?.[0] as { body: string };
		expect(request.body).not.toContain('root-id');
		expect(request.body).toContain('PATCH /drive/v3/files/file-1 HTTP/1.1');
	});

	it('treats files that are already gone as deleted', async () => {
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: {},
			text: ['HTTP/1.1 204 No Content', 'HTTP/1.1 404 Not Found'].join(
				'\r\n',
			),
		});
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.batchDelete(['file-1', 'missing-file']),
		).resolves.toBe(true);
	});

	it('fails when any nested deletion fails', async () => {
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: {},
			text: [
				'HTTP/1.1 204 No Content',
				'HTTP/1.1 403 Forbidden',
			].join('\r\n'),
		});
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.batchDelete(['file-1', 'forbidden-file']),
		).resolves.toBeUndefined();
	});
});

describe('Drive changes feed', () => {
	beforeEach(() => {
		requestUrl.mockReset();
	});

	it('follows pagination and returns the token to resume from', async () => {
		requestUrl
			.mockResolvedValueOnce({
				status: 200,
				headers: {},
				json: {
					changes: [{ fileId: 'a', removed: true }],
					nextPageToken: 'page-2',
				},
			})
			.mockResolvedValueOnce({
				status: 200,
				headers: {},
				json: {
					changes: [{ fileId: 'b', removed: true }],
					newStartPageToken: 'resume-here',
				},
			});
		const drive = getDriveClient(createPlugin());

		await expect(drive.getChanges('start')).resolves.toEqual({
			changes: [{ fileId: 'a', removed: true }, { fileId: 'b', removed: true }],
			newStartPageToken: 'resume-here',
		});
		expect(requestUrl).toHaveBeenCalledTimes(2);
	});

	it('returns no resume token when the feed cannot be read', async () => {
		requestUrl.mockRejectedValueOnce(new Error('network down'));
		const drive = getDriveClient(createPlugin());

		await expect(drive.getChanges('start')).resolves.toBeUndefined();
	});
});

describe('Drive root folder persistence', () => {
	it('validates a persisted root once and then reuses it', async () => {
		requestUrl.mockResolvedValue({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			text: '',
			json: {
				files: [
					{
						id: 'root-id',
						mimeType: 'application/vnd.google-apps.folder',
						trashed: false,
						properties: {
							obsidian: 'vault',
							vault: 'Test vault',
						},
					},
				],
			},
		});
		const plugin = {
			accessToken: {
				token: 'access-token',
				expiresAt: Date.now() + 3_600_000,
			},
			app: { vault: { getName: () => 'Test vault' } },
			settings: {
				refreshToken: 'refresh-token',
			},
			saveSettings: vi.fn(async () => undefined),
		};
		const drive = getDriveClient(plugin as never);

		await expect(drive.getRootFolderId(true)).resolves.toBe('root-id');
		await expect(drive.getRootFolderId()).resolves.toBe('root-id');

		expect(requestUrl).toHaveBeenCalledOnce();
		expect(plugin.saveSettings).toHaveBeenCalledOnce();
	});
});

describe('Drive master parent folder lookup and creation', () => {
	beforeEach(() => {
		requestUrl.mockReset();
	});

	it('finds existing master folder without vault filter and avoids duplicates', async () => {
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			text: '',
			json: {
				files: [
					{
						id: 'master-folder-123',
						name: 'Obsidian-Google-Drive',
						mimeType: 'application/vnd.google-apps.folder',
						trashed: false,
					},
				],
			},
		});

		const plugin = createPlugin();
		const drive = getDriveClient(plugin);

		const folderId = await drive.getOrCreateAppParentFolderId();

		expect(folderId).toBe('master-folder-123');
		expect(requestUrl).toHaveBeenCalledTimes(1);

		const firstCall = requestUrl.mock.calls[0]?.[0] as
			| { url?: string }
			| undefined;
		const searchCallUrl = firstCall?.url ?? '';
		expect(searchCallUrl).toBeTruthy();
		// The query must NOT include the vault property filter
		const decodedUrl = decodeURIComponent(searchCallUrl);
		expect(decodedUrl).not.toContain("key='vault'");
		expect(decodedUrl).toContain("name='Obsidian-Google-Drive'");
	});

	it('creates master folder with root parent when not found', async () => {
		// First call: search returns empty list
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			text: '',
			json: { files: [] },
		});
		// Second call: POST creates the folder
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			text: '',
			json: { id: 'new-master-folder-456' },
		});

		const plugin = createPlugin();
		const drive = getDriveClient(plugin);

		const folderId = await drive.getOrCreateAppParentFolderId();

		expect(folderId).toBe('new-master-folder-456');
		expect(requestUrl).toHaveBeenCalledTimes(2);

		const postCall = requestUrl.mock.calls[1]?.[0] as {
			method: string;
			body: string;
		};
		expect(postCall.method).toBe('POST');
		const postPayload = JSON.parse(postCall.body) as {
			name?: string;
			parents?: string[];
		};
		expect(postPayload.name).toBe('Obsidian-Google-Drive');
		expect(postPayload.parents).toEqual(['root']);
	});
});
