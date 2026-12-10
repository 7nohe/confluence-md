#!/usr/bin/env node

/**
 * CLI entry point for confluence-md
 * Usage: npx confluence-md <source> [options]
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command } from 'commander';
import packageJson from '../package.json' with { type: 'json' };
import { loadConfig } from './cli/config';
import {
	formatError,
	formatJsonOutput,
	formatMultiRunJsonOutput,
	printMultiRunOutput,
	printSuccessOutput,
} from './cli/output';
import { runSourceExecution } from './execution';
import { createInputsFromRaw } from './inputs';
import { createConsoleLogger, createSilentLogger, setLogger } from './logger';
import { buildReport, renderText } from './report';

/**
 * CLI options interface
 */
interface CliOptions {
	url?: string;
	email?: string;
	pageId?: string;
	spaceKey?: string;
	parentPageId?: string;
	writePageId?: boolean;
	title?: string;
	attachmentsBase?: string;
	imageMode?: string;
	downloadRemoteImages?: boolean;
	mermaidMacro?: string;
	skipUnchanged?: boolean;
	dryRun?: boolean;
	preview?: boolean;
	exclude?: string;
	json?: boolean;
	verbose?: boolean;
	config?: string;
}

const program = new Command();

program
	.name('confluence-md')
	.description('Convert Markdown (GFM) to Confluence Cloud storage format and update a page')
	.version(packageJson.version)
	.argument('<source>', 'Markdown file or directory path')
	.option('-u, --url <url>', 'Confluence base URL (or CONFLUENCE_BASE_URL env)')
	.option('-e, --email <email>', 'Confluence account email (or CONFLUENCE_EMAIL env)')
	.option('-p, --page-id <id>', 'Confluence page ID (or use frontmatter)')
	.option('-s, --space-key <key>', 'Confluence space key (creates new page if no page_id)')
	.option('--parent-page-id <id>', 'Parent page ID for new pages')
	.option('--no-write-page-id', 'Disable writing created page ID back to frontmatter')
	.option('--title <title>', 'Override page title')
	.option('--attachments-base <path>', 'Base directory for resolving image paths')
	.option('--image-mode <mode>', 'Image handling: upload or external', 'upload')
	.option('--download-remote-images', 'Download remote images as attachments')
	.option(
		'--mermaid-macro <name>',
		'Macro name for mermaid fences (match your Confluence Mermaid app)'
	)
	.option('--exclude <patterns>', 'Glob patterns to exclude files (comma-separated)')
	.option('--no-skip-unchanged', 'Update even if content unchanged')
	.option('--dry-run', 'Convert only; do not contact Confluence')
	.option('--preview', 'Read Confluence and report what a publish would change, without writing')
	.option('--json', 'Output results as JSON')
	.option('-v, --verbose', 'Enable verbose output')
	.option('-c, --config <path>', 'Path to config file')
	.action(async (source: string, options: CliOptions) => {
		try {
			await runCli(source, options);
		} catch (error) {
			console.error(formatError(error, options.json ?? false));
			process.exit(1);
		}
	});

/**
 * Main CLI execution logic
 */
async function runCli(source: string, options: CliOptions): Promise<void> {
	// Initialize logger (silent for JSON output)
	initializeLogger(options);

	// Load config file
	const config = loadConfig(options.config);

	// Resolve required inputs from CLI options, env vars, and config
	const apiToken = requireInput(
		process.env.CONFLUENCE_API_TOKEN,
		'API token',
		'Set CONFLUENCE_API_TOKEN environment variable.'
	);
	const confluenceBaseUrl = requireInput(
		options.url || process.env.CONFLUENCE_BASE_URL || config?.confluence_base_url,
		'Confluence URL',
		'Use --url flag, CONFLUENCE_BASE_URL env, or config file.'
	);
	const email = requireInput(
		options.email || process.env.CONFLUENCE_EMAIL || config?.email,
		'Email',
		'Use --email flag, CONFLUENCE_EMAIL env, or config file.'
	);

	// Validate source path exists
	const sourcePath = validateSourcePath(source);

	// Create inputs
	const inputs = createInputsFromRaw({
		source: sourcePath,
		confluenceBaseUrl,
		email,
		apiToken,
		pageId: options.pageId || config?.page_id,
		spaceKey: options.spaceKey || config?.space_key,
		parentPageId: options.parentPageId || config?.parent_page_id,
		writePageId: options.writePageId ?? config?.write_page_id,
		attachmentsBase: options.attachmentsBase || config?.attachments_base,
		titleOverride: options.title || config?.title_override,
		frontmatterPageIdKey: config?.frontmatter_page_id_key,
		exclude: options.exclude || config?.exclude?.join(','),
		imageMode: options.imageMode || config?.image_mode,
		downloadRemoteImages: options.downloadRemoteImages ?? config?.download_remote_images,
		mermaidMacro: options.mermaidMacro || config?.mermaid_macro,
		skipIfUnchanged: options.skipUnchanged ?? config?.skip_if_unchanged,
		dryRun: options.dryRun ?? config?.dry_run,
		preview: options.preview ?? config?.preview,
		notifyWatchers: config?.notify_watchers,
	});

	if (!options.json) {
		console.log(`Converting ${source}...`);
	}

	if (inputs.dryRun && inputs.preview) {
		inputs.preview = false;
		if (!options.json) {
			console.warn('Both --dry-run and --preview are set; --dry-run wins.');
		}
	}

	const execution = await runSourceExecution(inputs);
	if (inputs.preview) {
		if (options.json) {
			console.log(
				execution.mode === 'single'
					? formatJsonOutput(execution.result.outputs)
					: formatMultiRunJsonOutput(execution.result)
			);
		} else {
			console.log('');
			console.log(renderText(buildReport(execution, { preview: true, source })));
		}
	} else {
		outputResults(execution, options, inputs.dryRun);
	}

	if (execution.mode === 'multi' && execution.result.failures.length > 0) {
		process.exit(1);
	}

	process.exit(0);
}

/**
 * Initialize the logger based on options
 */
function initializeLogger(options: CliOptions): void {
	const logger = options.json
		? createSilentLogger()
		: createConsoleLogger(options.verbose ?? false);
	setLogger(logger);
}

/**
 * Require a value or exit with error
 */
function requireInput(value: string | undefined, errorName: string, hint: string): string {
	if (!value) {
		console.error(`Error: ${errorName} required.`);
		console.error(hint);
		process.exit(1);
	}
	return value;
}

/**
 * Validate source path exists and return resolved path
 */
function validateSourcePath(source: string): string {
	const sourcePath = path.resolve(source);
	if (!fs.existsSync(sourcePath)) {
		console.error(`Error: Source path not found: ${sourcePath}`);
		process.exit(1);
	}
	return sourcePath;
}

/**
 * Output results based on options
 */
function outputResults(
	execution: Awaited<ReturnType<typeof runSourceExecution>>,
	options: CliOptions,
	isDryRun: boolean
): void {
	if (execution.mode === 'single') {
		if (options.json) {
			console.log(formatJsonOutput(execution.result.outputs));
		} else if (!isDryRun) {
			printSuccessOutput(execution.result.outputs);
		}
		return;
	}

	if (options.json) {
		console.log(formatMultiRunJsonOutput(execution.result));
	} else {
		// Summary is printed by core.ts for dry-run
		printMultiRunOutput(execution.result);
	}
}

program.parse();
