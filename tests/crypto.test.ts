import { describe, expect, it, vi } from 'vitest';
import {
	decryptData,
	E2EEDecryptionError,
	encryptData,
	isEncrypted,
} from '../src/services/crypto/crypto-service';
import { decryptAllLocalFiles } from '../src/services/crypto/bulk-crypto-service';

vi.mock('obsidian', () => ({
	Notice: class {},
}));

describe('Zero-Knowledge E2EE Crypto Service', () => {
	const password = 'my-super-secret-vault-passphrase-2026';
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	it('detects encrypted payloads via isEncrypted', async () => {
		const plaintext = encoder.encode('Hello World vault content').buffer;
		expect(isEncrypted(plaintext)).toBe(false);

		const encrypted = await encryptData(plaintext, password);
		expect(isEncrypted(encrypted)).toBe(true);
	});

	it('successfully encrypts and decrypts text roundtrip', async () => {
		const rawText = '# My Top Secret Journal\n\nConfidential thoughts and plans.';
		const inputBuffer = encoder.encode(rawText).buffer;

		const encrypted = await encryptData(inputBuffer, password);
		expect(encrypted.byteLength).toBeGreaterThan(inputBuffer.byteLength);

		const decrypted = await decryptData(encrypted, password);
		expect(decoder.decode(decrypted)).toBe(rawText);
	});

	it('reuses a derived key instead of running PBKDF2 again', async () => {
		const plaintext = encoder.encode('Cached key payload').buffer;
		const encrypted = await encryptData(plaintext, password);
		const deriveKey = vi.spyOn(crypto.subtle, 'deriveKey');

		await decryptData(encrypted, password);
		await decryptData(encrypted, password);
		await decryptData(encrypted, password);

		// The salt travels inside the payload, so the key derived during encryption is
		// reused for every later read of the same file instead of 100 000 PBKDF2 rounds each.
		expect(deriveKey).not.toHaveBeenCalled();
		deriveKey.mockRestore();
	});

	it('does not cache a failed derivation', async () => {
		const plaintext = encoder.encode('Retry after a bad password').buffer;
		const encrypted = await encryptData(plaintext, password);

		await expect(decryptData(encrypted, 'wrong-password')).rejects.toThrow(
			E2EEDecryptionError,
		);
		await expect(decryptData(encrypted, password)).resolves.toBeInstanceOf(
			ArrayBuffer,
		);
	});

	it('produces distinct ciphertexts for identical inputs due to random salt and IV', async () => {
		const inputBuffer = encoder.encode('Deterministic input').buffer;

		const encrypted1 = new Uint8Array(await encryptData(inputBuffer, password));
		const encrypted2 = new Uint8Array(await encryptData(inputBuffer, password));

		expect(encrypted1).not.toEqual(encrypted2);
	});

	it('rejects decryption when given an incorrect password', async () => {
		const inputBuffer = encoder.encode('Secrets').buffer;
		const encrypted = await encryptData(inputBuffer, password);

		await expect(decryptData(encrypted, 'wrong-password')).rejects.toThrow(
			E2EEDecryptionError,
		);
	});

	it('rejects decryption on unencrypted plain text', async () => {
		const plaintext = encoder.encode('Plain markdown content without header').buffer;

		await expect(decryptData(plaintext, password)).rejects.toThrow(
			E2EEDecryptionError,
		);
	});

	it('rejects encryption when password is empty', async () => {
		const plaintext = encoder.encode('test').buffer;
		await expect(encryptData(plaintext, '')).rejects.toThrow();
	});

	it('rejects decryption on truncated payload', async () => {
		const plaintext = encoder.encode('Small note').buffer;
		const encrypted = await encryptData(plaintext, password);
		const truncated = encrypted.slice(0, 20); // Less than MIN_ENCRYPTED_PAYLOAD_BYTES

		await expect(decryptData(truncated, password)).rejects.toThrow(
			E2EEDecryptionError,
		);
	});

	it('bulk decrypts encrypted files in local vault and skips plaintext files', async () => {
		const rawText = '# Decrypted note content';
		const plaintextBuf = encoder.encode(rawText).buffer;
		const encryptedBuf = await encryptData(plaintextBuf, password);
		const alreadyPlainBuf = encoder.encode('# Already Plain').buffer;

		const file1 = { path: 'folder/secret.md' };
		const file2 = { path: 'notes/plain.md' };

		const readMap = new Map<unknown, ArrayBuffer>([
			[file1, encryptedBuf],
			[file2, alreadyPlainBuf],
		]);

		const plugin = {
			settings: { e2eePassword: password },
			app: {
				vault: {
					getFiles: vi.fn(() => [file1, file2]),
					readBinary: vi.fn(async (file: unknown) => readMap.get(file) ?? new ArrayBuffer(0)),
				},
			},
			modifyFile: vi.fn(async () => undefined),
		};

		const result = await decryptAllLocalFiles(plugin as never, true);

		expect(result.decrypted).toBe(1);
		expect(result.failed).toBe(0);
		expect(result.scanned).toBe(2);

		expect(plugin.modifyFile).toHaveBeenCalledTimes(1);
		const calls = plugin.modifyFile.mock.calls as unknown[][];
		const [callFile, callContent] = calls[0] as [unknown, ArrayBuffer];
		expect(callFile).toBe(file1);
		expect(decoder.decode(callContent)).toBe(rawText);
	});

	it('refuses bulk decryption when password is not set', async () => {
		const plugin = {
			settings: { e2eePassword: '' },
			app: { vault: { getFiles: vi.fn(() => []) } },
			modifyFile: vi.fn(),
		};

		const result = await decryptAllLocalFiles(plugin as never, true);
		expect(result.decrypted).toBe(0);
		expect(result.scanned).toBe(0);
	});
});
