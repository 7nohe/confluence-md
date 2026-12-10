import * as fs from 'node:fs';
import * as path from 'node:path';
import { minimatch } from 'minimatch';
import { type RunResult, runConversion } from './core';
import {
	extractFrontmatter,
	getPageIdFromFrontmatter,
	getTitleFromFrontmatter,
	writePageIdToFrontmatter,
} from './frontmatter';
import { PageIdNotFoundError, resolvePageTarget } from './inputs';
import { getLogger } from './logger';
import type {
	ActionInputs,
	MultiRunFailure,
	MultiRunItemResult,
	MultiRunResult,
	MultiRunSkipped,
	ResolvedSourceFile,
} from './types';

export type SourceExecutionResult =
	| {
			mode: 'single';
			result: RunResult;
	  }
	| {
			mode: 'multi';
			result: MultiRunResult;
	  };

export async function runSourceExecution(inputs: ActionInputs): Promise<SourceExecutionResult> {
	const sourcePath = path.resolve(inputs.source);

	if (!fs.existsSync(sourcePath)) {
		throw new Error(`Source path not found: ${sourcePath}`);
	}

	const stats = fs.statSync(sourcePath);

	if (stats.isFile()) {
		return {
			mode: 'single',
			result: await runFileConversion(inputs, sourcePath, { allowInputTargeting: true }),
		};
	}

	if (!stats.isDirectory()) {
		throw new Error(`Source path must be a Markdown file or directory: ${sourcePath}`);
	}

	const files = resolveMarkdownFiles(sourcePath, inputs.exclude);
	if (files.length === 0) {
		throw new Error(`No Markdown files found in directory: ${sourcePath}`);
	}

	return {
		mode: 'multi',
		result: await runMultipleSources(inputs, files),
	};
}

export function resolveMarkdownFiles(
	sourceDirectory: string,
	exclude: string[] = []
): ResolvedSourceFile[] {
	const root = path.resolve(sourceDirectory);
	const files = collectMarkdownFiles(root, root);

	const filtered =
		exclude.length > 0
			? files.filter((f) => {
					const relativePath = path.relative(root, f.path);
					return !exclude.some((pattern) => minimatch(relativePath, pattern, { dot: true }));
				})
			: files;

	filtered.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
	return filtered;
}

/**
 * Convert one Markdown file and update/create its Confluence page.
 *
 * `allowInputTargeting` controls whether the page_id/title_override inputs may
 * target this file (true for single-file mode; false in directory mode, where
 * each file must be targeted via its own frontmatter).
 */
async function runFileConversion(
	inputs: ActionInputs,
	filePath: string,
	options: { allowInputTargeting: boolean; displayPath?: string }
): Promise<RunResult> {
	const markdown = fs.readFileSync(filePath, 'utf-8');
	const { data: frontmatter, content: markdownBody } = extractFrontmatter(markdown);
	const resolvedInputs = createInputsForFile(inputs, filePath, frontmatter, {
		allowTitleOverrideInput: options.allowInputTargeting,
	});
	const frontmatterPageId = getPageIdFromFrontmatter(
		frontmatter,
		resolvedInputs.frontmatterPageIdKey
	);
	const pageTarget = resolvePageTarget(resolvedInputs, frontmatterPageId, {
		allowInputFallback: options.allowInputTargeting,
	});

	const result = await runConversion({
		inputs: resolvedInputs,
		markdownContent: markdownBody,
		frontmatter,
		pageTarget,
	});

	maybeWriteBackPageId(result, resolvedInputs, filePath, markdown, options.displayPath);
	return result;
}

async function runMultipleSources(
	inputs: ActionInputs,
	files: ResolvedSourceFile[]
): Promise<MultiRunResult> {
	const logger = getLogger();
	const results: MultiRunItemResult[] = [];
	const failures: MultiRunFailure[] = [];
	const skipped: MultiRunSkipped[] = [];

	if (inputs.pageId) {
		logger.warning('Ignoring page_id input because source is a directory.');
	}

	if (inputs.titleOverride) {
		logger.warning('Ignoring title_override input because source is a directory.');
	}

	for (const file of files) {
		logger.info(`Processing ${file.displayPath}...`);

		try {
			const result = await runFileConversion(inputs, file.path, {
				allowInputTargeting: false,
				displayPath: file.displayPath,
			});
			results.push({
				source: file.displayPath,
				pageUrl: result.outputs.pageUrl,
				pageId: result.outputs.pageId,
				version: result.outputs.version,
				updated: result.outputs.updated,
				attachmentsUploaded: result.outputs.attachmentsUploaded,
				contentHash: result.outputs.contentHash,
				created: result.outputs.created,
				title: result.outputs.title,
				imagesCount: result.outputs.imagesCount,
				preview: result.outputs.preview,
			});
		} catch (error) {
			if (error instanceof PageIdNotFoundError) {
				skipped.push({
					source: file.displayPath,
					reason: error.message,
				});
				logger.warning(`Skipped ${file.displayPath}: ${error.message}`);
			} else {
				const message = error instanceof Error ? error.message : 'Unknown error';
				failures.push({
					source: file.displayPath,
					error: message,
				});
				logger.error(`${file.displayPath}: ${message}`);
			}
		}
	}

	return {
		summary: {
			total: files.length,
			succeeded: results.length,
			failed: failures.length,
			skipped: skipped.length,
			updated: results.filter((item) => item.updated).length,
			attachmentsUploaded: results.reduce((sum, item) => sum + item.attachmentsUploaded, 0),
		},
		results,
		failures,
		skipped,
	};
}

function maybeWriteBackPageId(
	result: RunResult,
	inputs: ActionInputs,
	filePath: string,
	markdown: string,
	displayPath?: string
): void {
	if (!result.outputs.created || !inputs.writePageId || inputs.dryRun || inputs.preview) return;
	const logger = getLogger();
	const label = displayPath ? `${displayPath} frontmatter` : 'frontmatter';
	logger.info(`Writing page ID ${result.outputs.pageId} back to ${label}...`);
	writePageIdToFrontmatter(filePath, markdown, result.outputs.pageId, inputs.frontmatterPageIdKey);
}

function createInputsForFile(
	inputs: ActionInputs,
	filePath: string,
	frontmatter: Record<string, unknown>,
	options: {
		allowTitleOverrideInput: boolean;
	}
): ActionInputs {
	const frontmatterTitle = getTitleFromFrontmatter(frontmatter);

	return {
		...inputs,
		source: filePath,
		attachmentsBase: inputs.attachmentsBaseProvided
			? inputs.attachmentsBase
			: path.dirname(filePath),
		titleOverride: options.allowTitleOverrideInput
			? inputs.titleOverride || frontmatterTitle
			: frontmatterTitle,
	};
}

function collectMarkdownFiles(root: string, currentDirectory: string): ResolvedSourceFile[] {
	const entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
	const files: ResolvedSourceFile[] = [];

	for (const entry of entries) {
		const fullPath = path.join(currentDirectory, entry.name);

		if (entry.isDirectory()) {
			files.push(...collectMarkdownFiles(root, fullPath));
			continue;
		}

		if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.md') {
			continue;
		}

		files.push({
			path: fullPath,
			displayPath:
				path.relative(process.cwd(), fullPath) || path.relative(root, fullPath) || entry.name,
		});
	}

	return files;
}
