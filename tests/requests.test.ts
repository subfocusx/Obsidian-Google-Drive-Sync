import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	notices: [] as string[],
	requestUrl: vi.fn(),
}));

vi.mock('obsidian', () => ({
	Notice: class {
		constructor(message: string) {
			mocks.notices.push(message);
		}
	},
	requestUrl: mocks.requestUrl,
}));

import {
	formatErrorMessage,
	getDriveAgent,
	refreshAccessToken,
} from '../src/services/drive-agent';

const response = (status: number, json: unknown = {}, text = '') => ({
	status,
	headers: {},
	arrayBuffer: new ArrayBuffer(0),
	json,
	text,
});

const createPlugin = () => ({
	accessToken: { token: '', expiresAt: 0 },
	settings: {
		refreshToken: 'saved-token',
		clientId: 'custom-client-id',
		clientSecret: 'custom-client-secret',
	},
	saveSettings: vi.fn(async () => undefined),
});

describe('refreshAccessToken', () => {
	beforeEach(() => {
		mocks.notices.length = 0;
		mocks.requestUrl.mockReset();
	});

	it.each([400, 401, 403])(
		'keeps credentials when a token is rejected with HTTP %s',
		async (status) => {
			mocks.requestUrl.mockResolvedValue(response(status));
			const plugin = createPlugin();
			plugin.accessToken = { token: 'cached-access', expiresAt: 1234 };

			await refreshAccessToken(plugin as never);

			expect(plugin.settings.refreshToken).toBe('saved-token');
			expect(plugin.accessToken).toEqual({
				token: 'cached-access',
				expiresAt: 1234,
			});
			expect(plugin.saveSettings).not.toHaveBeenCalled();
		},
	);

	it.each([429, 500, 503])(
		'keeps the token after transient HTTP %s',
		async (status) => {
			mocks.requestUrl.mockResolvedValue(response(status));
			const plugin = createPlugin();

			await refreshAccessToken(plugin as never);

			expect(plugin.settings.refreshToken).toBe('saved-token');
			expect(plugin.saveSettings).not.toHaveBeenCalled();
			expect(mocks.notices.at(-1)).toContain('please try again');
		},
	);

	it('does not clear the saved token when a replacement token is rejected', async () => {
		mocks.requestUrl.mockResolvedValue(response(401));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never, 'replacement-token');

		expect(plugin.settings.refreshToken).toBe('saved-token');
		expect(plugin.accessToken).toEqual({ token: '', expiresAt: 0 });
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});

	it('keeps the token after a network failure', async () => {
		mocks.requestUrl.mockRejectedValue(new Error('offline'));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never);

		expect(plugin.settings.refreshToken).toBe('saved-token');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});

	it('stores a successful access token and expiry', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(1_000);
		mocks.requestUrl.mockResolvedValue(
			response(200, { access_token: 'access', expires_in: 3600 }),
		);
		const plugin = createPlugin();

		await expect(refreshAccessToken(plugin as never)).resolves.toEqual({
			token: 'access',
			expiresAt: 3_601_000,
		});
		expect(mocks.requestUrl).toHaveBeenCalledWith(
			{
				url: 'https://oauth2.googleapis.com/token',
				method: 'POST',
				contentType: 'application/x-www-form-urlencoded',
				body: new URLSearchParams({
					client_id: 'custom-client-id',
					client_secret: 'custom-client-secret',
					grant_type: 'refresh_token',
					refresh_token: 'saved-token',
				}).toString(),
				throw: false,
			},
		);
	});

	it('sends refresh request directly to Google OAuth token endpoint without clientSecret', async () => {
		mocks.requestUrl.mockResolvedValue(
			response(200, { access_token: 'access', expires_in: 3600 }),
		);
		const plugin = createPlugin();
		plugin.settings.clientSecret = '';

		await refreshAccessToken(plugin as never);

		expect(mocks.requestUrl).toHaveBeenCalledWith(
			expect.objectContaining({
				url: 'https://oauth2.googleapis.com/token',
				contentType: 'application/x-www-form-urlencoded',
				body: new URLSearchParams({
					client_id: 'custom-client-id',
					grant_type: 'refresh_token',
					refresh_token: 'saved-token',
				}).toString(),
			}),
		);
	});
});

describe('getDriveAgent', () => {
	it('adds authorization and serializes JSON requests', async () => {
		mocks.requestUrl.mockResolvedValue(response(200, { id: 'file-id' }));
		const plugin = createPlugin();
		plugin.accessToken = {
			token: 'access-token',
			expiresAt: Date.now() + 3_600_000,
		};

		const result = await getDriveAgent(plugin as never)
			.post('drive/v3/files', { json: { name: 'note.md' } })
			.json<{ id: string }>();

		expect(result).toEqual({ id: 'file-id' });
		expect(mocks.requestUrl).toHaveBeenCalledWith(
			expect.objectContaining({
				url: 'https://www.googleapis.com/drive/v3/files',
				method: 'POST',
				headers: { Authorization: 'Bearer access-token' },
				body: '{"name":"note.md"}',
				contentType: 'application/json',
				throw: false,
			}),
		);
	});

	it('formats HTML error responses and avoids raw HTML in notices', async () => {
		const html404 =
			'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>404 Not Found</title>404 Not Found';
		mocks.requestUrl.mockResolvedValue(response(404, {}, html404));
		const plugin = createPlugin();

		const agent = getDriveAgent(plugin as never);
		await expect(agent.get('drive/v3/files/nonexistent')).rejects.toThrow(
			'HTTP 404 (404 Not Found)',
		);

		expect(mocks.notices.at(-1)).toContain('HTTP 404 (404 Not Found)');
		expect(mocks.notices.at(-1)).not.toContain('<!doctype html>');
	});

	it('formats JSON error responses from Google Drive API cleanly', () => {
		const json403 = JSON.stringify({
			error: {
				code: 403,
				message:
					'Only files with binary content can be downloaded. Use Export with Docs Editors files.',
			},
		});

		const message = formatErrorMessage(403, json403);
		expect(message).toBe(
			'Only files with binary content can be downloaded. Use Export with Docs Editors files.',
		);
	});

	it('handles empty response bodies gracefully', () => {
		expect(formatErrorMessage(500, '')).toBe('HTTP 500');
		expect(formatErrorMessage(404, '   ')).toBe('HTTP 404');
	});
});

describe('Access token refresh coordination', () => {
	beforeEach(() => {
		mocks.notices.length = 0;
		mocks.requestUrl.mockReset();
	});

	const deferred = () => {
		let resolve: (value: unknown) => void = () => undefined;
		const promise = new Promise<unknown>((r) => {
			resolve = r;
		});
		return { promise, resolve };
	};

	const isTokenEndpoint = (url: string): boolean =>
		url.includes('oauth2.googleapis.com');

	it('performs a single token exchange for concurrent refreshes', async () => {
		const pending = deferred();
		mocks.requestUrl.mockImplementation(() => pending.promise);
		const plugin = createPlugin();

		const refreshes = Array.from({ length: 10 }, () =>
			refreshAccessToken(plugin as never),
		);
		await vi.waitFor(() => expect(mocks.requestUrl).toHaveBeenCalled());
		pending.resolve(response(200, { access_token: 'fresh', expires_in: 3600 }));

		const results = await Promise.all(refreshes);

		expect(mocks.requestUrl).toHaveBeenCalledOnce();
		expect(results.map((result) => result?.token)).toEqual(
			Array.from({ length: 10 }, () => 'fresh'),
		);
	});

	it('performs a single token exchange for concurrent Drive requests', async () => {
		mocks.requestUrl.mockImplementation(async ({ url }: { url: string }) =>
			isTokenEndpoint(url)
				? response(200, { access_token: 'fresh', expires_in: 3600 })
				: response(200, { id: 'file-id' }),
		);
		const plugin = createPlugin();
		// Expired but present: every request needs a refresh before it can run.
		plugin.accessToken = { token: 'stale', expiresAt: Date.now() - 1_000 };
		const agent = getDriveAgent(plugin as never);

		const requests = Array.from({ length: 10 }, () =>
			agent.get('drive/v3/files').json<{ id: string }>(),
		);

		await expect(Promise.all(requests)).resolves.toHaveLength(10);
		expect(
			mocks.requestUrl.mock.calls.filter(([options]) =>
				isTokenEndpoint((options as { url: string }).url),
			),
		).toHaveLength(1);
	});

	it('fails the Drive request instead of sending an expired token', async () => {
		mocks.requestUrl.mockImplementation(async ({ url }: { url: string }) => {
			if (isTokenEndpoint(url)) return response(400, { error: 'invalid_grant' });
			return response(200, { id: 'file-id' });
		});
		const plugin = createPlugin();
		plugin.accessToken = { token: 'stale', expiresAt: Date.now() - 1_000 };

		await expect(
			getDriveAgent(plugin as never).get('drive/v3/files').json(),
		).rejects.toThrow('authentication expired');
		expect(
			mocks.requestUrl.mock.calls.filter(([options]) =>
				!isTokenEndpoint((options as { url: string }).url),
			),
		).toHaveLength(0);
	});

	it('shows the rejected token notice only once', async () => {
		mocks.requestUrl.mockResolvedValue(response(400, { error: 'invalid_grant' }));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never);
		await refreshAccessToken(plugin as never);
		await refreshAccessToken(plugin as never);

		expect(mocks.requestUrl).toHaveBeenCalledTimes(3);
		expect(
			mocks.notices.filter((notice) => notice.includes('refresh token was rejected')),
		).toHaveLength(1);
	});

	it('does not deduplicate an explicitly supplied refresh token', async () => {
		const pending = deferred();
		mocks.requestUrl.mockImplementation(({ body }: { body?: string }) =>
			body?.includes('replacement-token')
				? Promise.resolve(response(200, { access_token: 'replacement', expires_in: 3600 }))
				: pending.promise,
		);
		const plugin = createPlugin();

		const stored = refreshAccessToken(plugin as never);
		await vi.waitFor(() => expect(mocks.requestUrl).toHaveBeenCalledTimes(1));
		await expect(
			refreshAccessToken(plugin as never, 'replacement-token'),
		).resolves.toEqual(expect.objectContaining({ token: 'replacement' }));

		pending.resolve(response(200, { access_token: 'fresh', expires_in: 3600 }));
		await expect(stored).resolves.toEqual(expect.objectContaining({ token: 'fresh' }));
		expect(mocks.requestUrl).toHaveBeenCalledTimes(2);
	});
});
