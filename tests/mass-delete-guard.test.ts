import { describe, expect, it } from 'vitest';
import {
	describeMassDeletion,
	isMassDeletion,
} from '../src/services/sync/mass-delete-guard';

describe('Mass deletion guard', () => {
	it('ignores small deletions', () => {
		expect(isMassDeletion(0, 500)).toBe(false);
		expect(isMassDeletion(4, 10)).toBe(false);
		expect(isMassDeletion(10, 500)).toBe(false);
	});

	it('flags a deletion that removes a large share of the vault', () => {
		expect(isMassDeletion(5, 20)).toBe(true);
		expect(isMassDeletion(120, 500)).toBe(true);
	});

	it('does not flag tiny vaults that only match the ratio', () => {
		// Two of three files is 66% but far too little to bother the user.
		expect(isMassDeletion(2, 3)).toBe(false);
		expect(isMassDeletion(5, 0)).toBe(false);
	});

	it('describes the impact in plain language', () => {
		expect(describeMassDeletion(5, 20)).toBe('5 of 20 synced files (25%)');
		expect(describeMassDeletion(3, 0)).toBe('3 of 0 synced files (0%)');
	});
});
