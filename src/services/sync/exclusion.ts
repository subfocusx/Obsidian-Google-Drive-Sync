/**
 * Selective synchronization and path exclusion filters.
 * Supports directory prefixes, file extensions, and glob-like wildcard patterns.
 * @module services/sync/exclusion
 */

/**
 * Junk that never belongs in a synced vault.
 *
 * Applied on top of the user's own patterns and deliberately not editable: every one of
 * these is either a local recycle bin, a build directory, or an OS metadata file, and
 * uploading them was only ever surprising. Paths matching these are ignored in both
 * directions and are never deleted on Drive.
 */
export const DEFAULT_EXCLUSION_PATTERNS: readonly string[] = [
	'.trash/', // Obsidian's local trash: deleted notes are not new notes to upload
	'.git/',
	'node_modules/',
	'**/.DS_Store',
	'**/Thumbs.db',
	'**/desktop.ini',
	'*.tmp',
	'*.part',
	'*.crdownload',
];

/**
 * Parses raw exclusion rules into a normalized array of pattern strings.
 *
 * Newlines and commas both separate rules, as the settings description promises; `#`
 * starts a comment.
 *
 * @param raw - Raw multiline string of exclusion patterns.
 * @returns Cleaned array of non-empty pattern strings.
 */
export const parseExclusionPatterns = (raw: string): string[] =>
	raw
		.split(/[\n,]/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'));

/**
 * Checks if a relative vault path matches any configured exclusion patterns.
 *
 * @param path - Relative path inside the vault (e.g. "Work/temp/draft.md").
 * @param patterns - List of exclusion pattern strings.
 * @returns True if the path matches at least one exclusion rule, false otherwise.
 *
 * @example
 * ```typescript
 * isPathExcluded('temp/notes.md', ['temp/']); // true
 * isPathExcluded('data/backup.tmp', ['*.tmp']); // true
 * isPathExcluded('notes/meeting.md', ['temp/']); // false
 * ```
 */
export const isPathExcluded = (path: string, patterns: string[]): boolean =>
	isPathExcludedBy(path, patterns) ||
	isPathExcludedBy(path, DEFAULT_EXCLUSION_PATTERNS);

/**
 * Checks a path against a single list of patterns.
 *
 * @param path - Relative vault path.
 * @param patterns - Patterns to test in order.
 * @returns True when the path matches at least one pattern.
 */
const isPathExcludedBy = (path: string, patterns: readonly string[]): boolean => {
	if (!patterns.length || !path) return false;

	const normalizedPath = path.startsWith('/') ? path.slice(1) : path;

	for (const pattern of patterns) {
		const cleanPattern = pattern.startsWith('/') ? pattern.slice(1) : pattern;

		// Directory match (e.g. "temp/" or "archives/")
		if (cleanPattern.endsWith('/')) {
			if (
				normalizedPath.startsWith(cleanPattern) ||
				normalizedPath === cleanPattern.slice(0, -1) ||
				normalizedPath.includes(`/${cleanPattern}`)
			) {
				return true;
			}
			continue;
		}

		// Extension wildcard match (e.g. "*.tmp" or "*.bak")
		if (cleanPattern.startsWith('*.')) {
			const ext = cleanPattern.slice(1); // ".tmp"
			if (normalizedPath.endsWith(ext)) {
				return true;
			}
			continue;
		}

		// Exact match
		if (normalizedPath === cleanPattern) {
			return true;
		}

		// Subdirectory glob match (e.g. "private/**")
		if (cleanPattern.endsWith('/**')) {
			const base = cleanPattern.slice(0, -3);
			if (normalizedPath === base || normalizedPath.startsWith(`${base}/`)) {
				return true;
			}
			continue;
		}

		// Any other wildcard pattern (e.g. "*(Conflict *).md"): matched against the whole
		// path, and against the file name alone when the pattern has no separator, so a
		// single rule covers files in every folder.
		if (cleanPattern.includes('*') || cleanPattern.includes('?')) {
			const wildcard = compileWildcard(cleanPattern);
			if (wildcard.test(normalizedPath)) return true;
			if (!cleanPattern.includes('/')) {
				const fileName = normalizedPath.split('/').pop() ?? normalizedPath;
				if (wildcard.test(fileName)) return true;
			}
			continue;
		}
	}

	return false;
};

/** Compiled wildcard patterns, so a pull does not recompile them per file. */
const wildcardCache = new Map<string, RegExp>();

/**
 * Compiles a glob-like pattern into a regular expression.
 *
 * `*` matches within one path segment, `**` matches across segments, `?` matches a single
 * character. Everything else is matched literally.
 *
 * @param pattern - Pattern containing at least one wildcard.
 * @returns Anchored regular expression.
 */
const compileWildcard = (pattern: string): RegExp => {
	const cached = wildcardCache.get(pattern);
	if (cached) return cached;

	const GLOBSTAR_SLASH = '@@globstar-slash@@';
	const GLOBSTAR = '@@globstar@@';

	const source = pattern
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		// `?` is expanded before the other replacements, so the regex syntax they insert
		// (`(?:.*/)?`) is not rewritten by it.
		.replace(/\?/g, '[^/]')
		// `**/` also matches "no directory at all", like in .gitignore.
		.replace(/\*\*\//g, GLOBSTAR_SLASH)
		.replace(/\*\*/g, GLOBSTAR)
		.replace(/\*/g, '[^/]*')
		.split(GLOBSTAR_SLASH)
		.join('(?:.*/)?')
		.split(GLOBSTAR)
		.join('.*');
	const compiled = new RegExp(`^${source}$`);
	if (wildcardCache.size > 100) wildcardCache.clear();
	wildcardCache.set(pattern, compiled);
	return compiled;
};
