#!/usr/bin/env node
/**
 * Smoke test for the bundled artifacts (run after `npm run build`).
 *
 * Runs dist/cli/index.js and dist/index.js (the GitHub Action) in dry-run mode
 * against a copy of test-fixtures/sample.md. Dry run never contacts Confluence,
 * so this verifies that the ncc bundles load and run end to end with the
 * current dependencies.
 *
 * Every run uses a fresh temporary working directory and an environment
 * without CONFLUENCE_* variables, so a developer's local .confluence.yml or
 * shell settings cannot change the result.
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { load as parseYaml } from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const cliBundle = path.join(root, 'dist/cli/index.js');
const actionBundle = path.join(root, 'dist/index.js');
const fixturePageId = '12345678';
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'confluence-md-smoke-'));
const fixture = 'sample.md';
fs.copyFileSync(path.join(root, 'test-fixtures/sample.md'), path.join(workDir, fixture));

// Strip inherited Confluence settings so only what each case passes is used.
const baseEnv = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('CONFLUENCE_'))
);

let failed = false;

function run(label, args, env = {}) {
	const result = spawnSync(process.execPath, args, {
		cwd: workDir,
		encoding: 'utf-8',
		env: { ...baseEnv, ...env },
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

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

const isContentHash = (value) => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
const connection = ['--url', 'https://example.atlassian.net', '--email', 'test@example.com'];
const token = { CONFLUENCE_API_TOKEN: 'dummy-token' };

try {
	// CLI: --help
	const help = run('cli --help', [cliBundle, '--help']);
	if (help !== undefined) {
		check(
			'cli --help lists options',
			help.includes('--dry-run') && help.includes('--space-key'),
			help
		);
	}

	// CLI: --version reports the version from package.json
	const expectedVersion = JSON.parse(
		fs.readFileSync(path.join(root, 'package.json'), 'utf-8')
	).version;
	const versionOut = run('cli --version', [cliBundle, '--version']);
	if (versionOut !== undefined) {
		check(
			`cli --version matches package.json (${expectedVersion})`,
			versionOut.trim() === expectedVersion,
			versionOut
		);
	}

	// CLI: dry run with JSON output
	const cliOut = run(
		'cli --dry-run --json',
		[cliBundle, fixture, ...connection, '--dry-run', '--json'],
		token
	);
	if (cliOut !== undefined) {
		const json = parseJson(cliOut);
		check(
			'cli dry run returns JSON with page ID and content hash',
			json?.pageId === fixturePageId && isContentHash(json?.contentHash),
			cliOut
		);
	}

	// CLI: URL and email come only from a YAML config file (exercises js-yaml in the bundle).
	// A config that fails to parse is only a warning, so a missing URL would fail the run.
	const configPath = path.join(workDir, 'smoke-config.yml');
	fs.writeFileSync(
		configPath,
		'confluence_base_url: https://example.atlassian.net\nemail: test@example.com\n'
	);
	const configOut = run(
		'cli --config (YAML)',
		[cliBundle, fixture, '--config', configPath, '--dry-run', '--json'],
		token
	);
	if (configOut !== undefined) {
		check(
			'cli reads URL and email from a YAML config file',
			parseJson(configOut)?.pageId === fixturePageId,
			configOut
		);
	}

	// CLI: directory source with --exclude (exercises minimatch in the bundle).
	const docsDir = path.join(workDir, 'docs');
	fs.mkdirSync(path.join(docsDir, 'draft'), { recursive: true });
	fs.writeFileSync(
		path.join(docsDir, 'keep.md'),
		'---\nconfluence_page_id: "111"\n---\n\n# Keep\n'
	);
	fs.writeFileSync(
		path.join(docsDir, 'draft', 'wip.md'),
		'---\nconfluence_page_id: "222"\n---\n\n# WIP\n'
	);
	const excludeOut = run(
		'cli directory --exclude',
		[cliBundle, 'docs', ...connection, '--exclude', 'draft/**', '--dry-run', '--json'],
		token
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

	// Action: dry run via INPUT_* env vars, outputs written to GITHUB_OUTPUT.
	// The runner passes action.yml defaults as INPUT_* too, so mirror that here.
	const actionYml = parseYaml(fs.readFileSync(path.join(root, 'action.yml'), 'utf-8'));
	const defaultInputs = Object.fromEntries(
		Object.entries(actionYml.inputs)
			.filter(([, spec]) => spec.default !== undefined)
			.map(([name, spec]) => [`INPUT_${name.toUpperCase()}`, String(spec.default)])
	);
	const outputFile = path.join(workDir, 'github-output');
	fs.writeFileSync(outputFile, '');
	const actionOut = run('action dry run', [actionBundle], {
		...defaultInputs,
		INPUT_CONFLUENCE_BASE_URL: 'https://example.atlassian.net',
		INPUT_EMAIL: 'test@example.com',
		INPUT_API_TOKEN: 'dummy-token',
		INPUT_SOURCE: fixture,
		INPUT_DRY_RUN: 'true',
		GITHUB_OUTPUT: outputFile,
	});
	if (actionOut !== undefined) {
		// @actions/core writes each output as: name<<DELIMITER\nvalue\nDELIMITER\n
		const raw = fs.readFileSync(outputFile, 'utf-8');
		const outputs = {};
		for (const match of raw.matchAll(/^([^\n<]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
			outputs[match[1]] = match[3];
		}
		check(
			'action dry run sets page_id and content_hash outputs',
			outputs.page_id === fixturePageId && isContentHash(outputs.content_hash),
			`${actionOut}\n--- GITHUB_OUTPUT ---\n${raw}`
		);
	}

	// Preview: run against scripts/mock-confluence.mjs, a read-only stand-in for
	// the Confluence API, and check what each fixture would do.
	fs.cpSync(path.join(root, 'test-fixtures/preview'), path.join(workDir, 'preview'), {
		recursive: true,
	});
	const newPageBefore = fs.readFileSync(path.join(workDir, 'preview/new-page.md'), 'utf-8');
	const mock = spawn(process.execPath, [path.join(root, 'scripts/mock-confluence.mjs')], {
		stdio: ['ignore', 'pipe', 'inherit'],
	});
	try {
		const port = await new Promise((resolve, reject) => {
			let buffered = '';
			mock.stdout.on('data', (chunk) => {
				buffered += chunk;
				const match = /listening (\d+)/.exec(buffered);
				if (match) resolve(Number(match[1]));
			});
			mock.on('exit', (code) => reject(new Error(`mock-confluence exited with ${code}`)));
		});
		const mockUrl = `http://127.0.0.1:${port}`;
		const expected = {
			'changed.md': { status: 'update', editedInConfluence: false },
			'edited-in-confluence.md': { status: 'update', editedInConfluence: true },
			'new-page.md': { status: 'create', editedInConfluence: false },
			'unchanged.md': { status: 'unchanged', editedInConfluence: false },
		};

		const previewOut = run(
			'cli --preview --json',
			[
				cliBundle,
				'preview',
				'--url',
				mockUrl,
				'--email',
				'test@example.com',
				'--space-key',
				'DOCS',
				'--preview',
				'--json',
			],
			token
		);
		if (previewOut !== undefined) {
			const multi = parseJson(previewOut);
			const actual = Object.fromEntries(
				(multi?.results ?? []).map((item) => [
					path.basename(item.source),
					{ status: item.preview?.status, editedInConfluence: item.preview?.editedInConfluence },
				])
			);
			check(
				'cli --preview reports create / update / unchanged / edited-in-Confluence',
				JSON.stringify(actual, Object.keys(expected).sort()) ===
					JSON.stringify(expected, Object.keys(expected).sort()) &&
					multi?.failures?.length === 0,
				previewOut
			);
		}

		const summaryFile = path.join(workDir, 'step-summary.md');
		const previewOutputFile = path.join(workDir, 'github-output-preview');
		fs.writeFileSync(summaryFile, '');
		fs.writeFileSync(previewOutputFile, '');
		const actionPreviewOut = run('action preview', [actionBundle], {
			...defaultInputs,
			INPUT_CONFLUENCE_BASE_URL: mockUrl,
			INPUT_EMAIL: 'test@example.com',
			INPUT_API_TOKEN: 'dummy-token',
			INPUT_SOURCE: 'preview',
			INPUT_SPACE_KEY: 'DOCS',
			INPUT_PREVIEW: 'true',
			GITHUB_OUTPUT: previewOutputFile,
			GITHUB_STEP_SUMMARY: summaryFile,
		});
		if (actionPreviewOut !== undefined) {
			const summary = fs.readFileSync(summaryFile, 'utf-8');
			check(
				'action preview writes the table to the job summary',
				summary.includes('### Confluence preview') &&
					summary.includes('🆕 Will create: 1') &&
					summary.includes('✏️ Will update: 2') &&
					summary.includes('✅ No change: 1') &&
					summary.includes('Last edited in Confluence'),
				`${actionPreviewOut}\n--- summary ---\n${summary}`
			);
		}

		const { writes } = await (await fetch(`${mockUrl}/__writes`)).json();
		check('preview never writes to Confluence', writes === 0, `writes: ${writes}`);
		check(
			'preview leaves frontmatter untouched',
			fs.readFileSync(path.join(workDir, 'preview/new-page.md'), 'utf-8') === newPageBefore
		);
	} finally {
		mock.kill();
	}
} finally {
	fs.rmSync(workDir, { recursive: true, force: true });
}

if (failed) {
	process.exit(1);
}
console.log('Smoke test passed.');
