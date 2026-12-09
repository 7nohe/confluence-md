#!/usr/bin/env node
/**
 * Smoke test for the bundled artifacts (run after `npm run build`).
 *
 * Runs dist/cli/index.js and dist/index.js (the GitHub Action) in dry-run mode
 * against test-fixtures/sample.md. Dry run never contacts Confluence, so this
 * verifies that the ncc bundles load and run end to end with the current
 * dependencies.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import yaml from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const fixture = 'test-fixtures/sample.md';
let failed = false;

function run(label, args, env) {
	const result = spawnSync(process.execPath, args, {
		cwd: root,
		encoding: 'utf-8',
		env: { ...process.env, ...env },
	});
	if (result.status !== 0) {
		failed = true;
		console.error(`✗ ${label} exited with ${result.status}`);
		console.error(result.stdout);
		console.error(result.stderr);
		return undefined;
	}
	return result.stdout;
}

function check(label, condition, detail) {
	if (condition) {
		console.log(`✓ ${label}`);
	} else {
		failed = true;
		console.error(`✗ ${label}${detail ? `\n${detail}` : ''}`);
	}
}

// CLI: --help
const help = run('cli --help', ['dist/cli/index.js', '--help']);
if (help !== undefined) {
	check(
		'cli --help lists options',
		help.includes('--dry-run') && help.includes('--space-key'),
		help
	);
}

// CLI: dry run with JSON output
const cliOut = run(
	'cli --dry-run --json',
	[
		'dist/cli/index.js',
		fixture,
		'--url',
		'https://example.atlassian.net',
		'--email',
		'test@example.com',
		'--dry-run',
		'--json',
	],
	{ CONFLUENCE_API_TOKEN: 'dummy-token' }
);
if (cliOut !== undefined) {
	let json;
	try {
		json = JSON.parse(cliOut);
	} catch {
		// handled below
	}
	check(
		'cli dry run returns JSON with page ID and content hash',
		json?.pageId === '12345678' && /^[0-9a-f]{16}$/.test(json?.contentHash ?? ''),
		cliOut
	);
}

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'confluence-md-smoke-'));

// CLI: URL and email come only from a YAML config file (exercises js-yaml in the bundle).
// A config that fails to parse is only a warning, so a missing URL would fail the run.
const configPath = path.join(tmpRoot, 'config.yml');
fs.writeFileSync(
	configPath,
	'confluence_base_url: https://example.atlassian.net\nemail: test@example.com\n'
);
const configOut = run(
	'cli --config (YAML)',
	['dist/cli/index.js', fixture, '--config', configPath, '--dry-run', '--json'],
	{ CONFLUENCE_API_TOKEN: 'dummy-token', CONFLUENCE_BASE_URL: '', CONFLUENCE_EMAIL: '' }
);
if (configOut !== undefined) {
	check(
		'cli reads URL and email from a YAML config file',
		parseJson(configOut)?.pageId === '12345678',
		configOut
	);
}

// CLI: directory source with --exclude (exercises minimatch in the bundle).
const docsDir = path.join(tmpRoot, 'docs');
fs.mkdirSync(path.join(docsDir, 'draft'), { recursive: true });
fs.writeFileSync(path.join(docsDir, 'keep.md'), '---\nconfluence_page_id: "111"\n---\n\n# Keep\n');
fs.writeFileSync(
	path.join(docsDir, 'draft', 'wip.md'),
	'---\nconfluence_page_id: "222"\n---\n\n# WIP\n'
);
const excludeOut = run(
	'cli directory --exclude',
	[
		'dist/cli/index.js',
		docsDir,
		'--url',
		'https://example.atlassian.net',
		'--email',
		'test@example.com',
		'--exclude',
		'draft/**',
		'--dry-run',
		'--json',
	],
	{ CONFLUENCE_API_TOKEN: 'dummy-token' }
);
if (excludeOut !== undefined) {
	const multi = parseJson(excludeOut);
	check(
		'cli --exclude skips matching files in a directory source',
		multi?.mode === 'multi' &&
			multi.summary?.total === 1 &&
			multi.results?.length === 1 &&
			multi.results[0].pageId === '111',
		excludeOut
	);
}
fs.rmSync(tmpRoot, { recursive: true, force: true });

// Action: dry run via INPUT_* env vars, outputs written to GITHUB_OUTPUT.
// The runner passes action.yml defaults as INPUT_* too, so mirror that here.
const actionYml = yaml.load(fs.readFileSync(path.join(root, 'action.yml'), 'utf-8'));
const defaultInputs = Object.fromEntries(
	Object.entries(actionYml.inputs)
		.filter(([, spec]) => spec.default !== undefined)
		.map(([name, spec]) => [`INPUT_${name.toUpperCase()}`, String(spec.default)])
);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'confluence-md-smoke-'));
const outputFile = path.join(tmpDir, 'output');
fs.writeFileSync(outputFile, '');
const actionOut = run('action dry run', ['dist/index.js'], {
	...defaultInputs,
	INPUT_CONFLUENCE_BASE_URL: 'https://example.atlassian.net',
	INPUT_EMAIL: 'test@example.com',
	INPUT_API_TOKEN: 'dummy-token',
	INPUT_SOURCE: fixture,
	INPUT_DRY_RUN: 'true',
	GITHUB_OUTPUT: outputFile,
});
if (actionOut !== undefined) {
	const outputs = fs.readFileSync(outputFile, 'utf-8');
	check(
		'action dry run writes page_id and content_hash outputs',
		outputs.includes('page_id') && outputs.includes('12345678') && outputs.includes('content_hash'),
		`${actionOut}\n--- GITHUB_OUTPUT ---\n${outputs}`
	);
}
fs.rmSync(tmpDir, { recursive: true, force: true });

if (failed) {
	process.exit(1);
}
console.log('Smoke test passed.');
