import { describe, expect, it } from 'vitest';
import {
	DEFAULT_EXCLUSION_PATTERNS,
	isPathExcluded,
	parseExclusionPatterns,
} from '../src/services/sync/exclusion';

describe('Exclusion Service', () => {
	describe('parseExclusionPatterns', () => {
		it('parses multiline exclusion rules and trims whitespace', () => {
			const raw = `
				*.tmp
				temp/
				# This is a comment
				private/**
				
				.git/
			`;
			const patterns = parseExclusionPatterns(raw);
			expect(patterns).toEqual(['*.tmp', 'temp/', 'private/**', '.git/']);
		});

		it('returns an empty array when given empty string or comments only', () => {
			expect(parseExclusionPatterns('')).toEqual([]);
			expect(parseExclusionPatterns('   \n# comment\n   ')).toEqual([]);
		});

		it('splits on commas as the settings description promises', () => {
			expect(parseExclusionPatterns('*.tmp, temp/ , private/**')).toEqual([
				'*.tmp',
				'temp/',
				'private/**',
			]);
			expect(parseExclusionPatterns('*.tmp,\n# note\ntemp/')).toEqual([
				'*.tmp',
				'temp/',
			]);
		});
	});

	describe('isPathExcluded', () => {
		it('returns false when patterns list is empty', () => {
			expect(isPathExcluded('notes/todo.md', [])).toBe(false);
		});

		it('matches directory prefix patterns', () => {
			const patterns = ['temp/', 'archives/'];
			expect(isPathExcluded('temp/draft.md', patterns)).toBe(true);
			expect(isPathExcluded('sub/temp/draft.md', patterns)).toBe(true);
			expect(isPathExcluded('temp', patterns)).toBe(true);
			expect(isPathExcluded('archives/old.md', patterns)).toBe(true);
			expect(isPathExcluded('notes/temp-file.md', patterns)).toBe(false);
		});

		it('matches extension wildcard patterns (*.ext)', () => {
			const patterns = ['*.tmp', '*.bak'];
			expect(isPathExcluded('scratch.tmp', patterns)).toBe(true);
			expect(isPathExcluded('folder/backup.bak', patterns)).toBe(true);
			expect(isPathExcluded('scratch.tmpx', patterns)).toBe(false);
			expect(isPathExcluded('backup.bak.md', patterns)).toBe(false);
		});

		it('matches exact relative paths', () => {
			const patterns = ['config.json', 'secrets/passwords.txt'];
			expect(isPathExcluded('config.json', patterns)).toBe(true);
			expect(isPathExcluded('/config.json', patterns)).toBe(true);
			expect(isPathExcluded('sub/config.json', patterns)).toBe(false);
			expect(isPathExcluded('secrets/passwords.txt', patterns)).toBe(true);
		});

		it('ignores local junk even without user patterns', () => {
			expect(DEFAULT_EXCLUSION_PATTERNS.length).toBeGreaterThan(0);
			expect(isPathExcluded('.trash/Untitled.md', [])).toBe(true);
			expect(isPathExcluded('.trash', [])).toBe(true);
			expect(isPathExcluded('projects/app/node_modules/pkg/index.js', [])).toBe(
				true,
			);
			expect(isPathExcluded('.git/HEAD', [])).toBe(true);
			expect(isPathExcluded('notes/.DS_Store', [])).toBe(true);
			expect(isPathExcluded('notes/Thumbs.db', [])).toBe(true);
			expect(isPathExcluded('notes/desktop.ini', [])).toBe(true);
			expect(isPathExcluded('download.part', [])).toBe(true);
			// Real notes stay untouched by the built-in list.
			expect(isPathExcluded('notes/todo.md', [])).toBe(false);
			expect(isPathExcluded('Daily/2026-12-11.md', [])).toBe(false);
		});

		it('matches wildcards anywhere in the name', () => {
			const patterns = ['*(Conflict *).md', 'draft-?.md', 'exports/**/result-*.csv'];

			expect(
				isPathExcluded(
					'Daily/2026-12-11 (Conflict 2026-12-11 120000).md',
					patterns,
				),
			).toBe(true);
			expect(
				isPathExcluded('Daily/2026-12-11 (Conflict 2026-12-11).md', patterns),
			).toBe(true);
			expect(isPathExcluded('Daily/2026-12-11.md', patterns)).toBe(false);
			expect(isPathExcluded('notes/draft-1.md', patterns)).toBe(true);
			expect(isPathExcluded('notes/draft-12.md', patterns)).toBe(false);
			expect(isPathExcluded('exports/2026/result-q1.csv', patterns)).toBe(true);
			expect(isPathExcluded('exports/result-q1.csv', patterns)).toBe(true);
		});

		it('keeps matching the documented pattern forms literally', () => {
			// A pattern with a separator must not match a same-named file elsewhere.
			expect(isPathExcluded('other/config.json', ['config.json'])).toBe(false);
			// Parentheses and dots are literal, not regular expressions.
			expect(isPathExcluded('a(1).md', ['a(1).md'])).toBe(true);
			expect(isPathExcluded('ab.md', ['a(b)?.md'])).toBe(false);
		});

		it('matches glob subdirectory patterns (**)', () => {
			const patterns = ['private/**', 'vault/secret/**'];
			expect(isPathExcluded('private', patterns)).toBe(true);
			expect(isPathExcluded('private/notes.md', patterns)).toBe(true);
			expect(isPathExcluded('private/deep/sub/notes.md', patterns)).toBe(true);
			expect(isPathExcluded('vault/secret/token.txt', patterns)).toBe(true);
			expect(isPathExcluded('other/private/notes.md', patterns)).toBe(false);
		});
	});
});
