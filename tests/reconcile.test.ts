import { describe, expect, it } from 'vitest';
import {
	decideSync,
	forgetSyncedHash,
	getSyncedHash,
	moveSyncedHash,
	rememberSyncedHash,
} from '../src/services/sync/reconcile';
import type { PluginSettings } from '../src/types';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const C = 'c'.repeat(32);

const settings = (overrides: Partial<PluginSettings> = {}): PluginSettings =>
	({ syncedHashes: {}, ...overrides }) as PluginSettings;

describe('Three-way sync decision', () => {
	it('downloads a file the vault does not have', () => {
		expect(decideSync({ remoteHash: A })).toBe('remote-wins');
		expect(decideSync({ localHash: undefined, remoteHash: A, baseHash: B })).toBe(
			'remote-wins',
		);
	});

	it('reports identical content as unchanged', () => {
		expect(decideSync({ localHash: A, remoteHash: A })).toBe('unchanged');
		expect(decideSync({ localHash: A, remoteHash: A, baseHash: B })).toBe(
			'unchanged',
		);
	});

	it('takes the remote version when only Drive changed', () => {
		// Local content is exactly what was synchronized last time.
		expect(decideSync({ localHash: A, remoteHash: B, baseHash: A })).toBe(
			'remote-wins',
		);
	});

	it('keeps the local edit when only the vault changed', () => {
		// Drive still holds the last synchronized content.
		expect(decideSync({ localHash: B, remoteHash: A, baseHash: A })).toBe(
			'local-wins',
		);
	});

	it('reports a conflict when both sides moved away from the base', () => {
		expect(decideSync({ localHash: B, remoteHash: C, baseHash: A })).toBe(
			'conflict',
		);
	});

	it('reports a conflict when there is no history for the path', () => {
		// First sync after an upgrade: nothing is known, both versions must survive.
		expect(decideSync({ localHash: B, remoteHash: C })).toBe('conflict');
	});

	it('compares hashes case-insensitively', () => {
		expect(
			decideSync({ localHash: A.toUpperCase(), remoteHash: A }),
		).toBe('unchanged');
	});
});

describe('Synchronized content state', () => {
	it('remembers, returns, and forgets a hash', () => {
		const settings = createSettings();

		rememberSyncedHash(settings, 'notes/a.md', A);
		expect(getSyncedHash(settings, 'notes/a.md')).toBe(A);

		forgetSyncedHash(settings, 'notes/a.md');
		expect(getSyncedHash(settings, 'notes/a.md')).toBeUndefined();
	});

	it('moves the hash when a note is renamed', () => {
		const settings = createSettings();
		rememberSyncedHash(settings, 'old/name.md', A);

		moveSyncedHash(settings, 'old/name.md', 'new/name.md');

		expect(getSyncedHash(settings, 'old/name.md')).toBeUndefined();
		expect(getSyncedHash(settings, 'new/name.md')).toBe(A);
	});

	it('does not create state for a rename it knows nothing about', () => {
		const settings = createSettings();

		moveSyncedHash(settings, 'unknown.md', 'other.md');

		expect(settings.syncedHashes).toEqual({});
	});

	it('tolerates settings saved before the field existed', () => {
		// A 1.0.4 data.json has no `syncedHashes` key at all.
		const legacy = { syncedHashes: undefined } as unknown as PluginSettings;

		expect(getSyncedHash(legacy, 'a.md')).toBeUndefined();
		rememberSyncedHash(legacy, 'a.md', A);
		expect(getSyncedHash(legacy, 'a.md')).toBe(A);
		forgetSyncedHash(legacy, 'a.md');
		expect(getSyncedHash(legacy, 'a.md')).toBeUndefined();
	});

	it('ignores empty paths and hashes', () => {
		const settings = createSettings();

		rememberSyncedHash(settings, '', A);
		rememberSyncedHash(settings, 'a.md', '');

		expect(settings.syncedHashes).toEqual({});
	});
});

const createSettings = (): PluginSettings => settings();
