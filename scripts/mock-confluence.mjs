#!/usr/bin/env node
/**
 * A tiny stand-in for the Confluence Cloud REST API, for exercising preview
 * mode end to end without a real site (smoke test and the Test Action
 * workflow). It serves the pages that test-fixtures/preview/*.md target:
 *
 *   201  last published by confluence-md, different content  -> update
 *   202  last published by confluence-md with the same hash  -> unchanged
 *   203  latest version edited in Confluence                 -> update + warning
 *   space DOCS                                               -> new-page.md is created
 *
 * Any write (non-GET) is refused with 405 and counted; GET /__writes returns
 * the count so callers can assert that preview never writes.
 *
 * Usage: node scripts/mock-confluence.mjs [--port 8787]
 * Prints "listening <port>" once ready. Requires dist/cli (npm run build) to
 * compute the content hash of the unchanged fixture.
 */

import { spawnSync } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const portArg = process.argv.indexOf('--port');
const port = portArg === -1 ? 0 : Number(process.argv[portArg + 1]);

function contentHashOf(file) {
	const result = spawnSync(
		process.execPath,
		[
			path.join(root, 'dist/cli/index.js'),
			file,
			'--dry-run',
			'--json',
			'--url',
			'https://example.atlassian.net',
			'--email',
			'mock@example.com',
		],
		{ encoding: 'utf-8', env: { ...process.env, CONFLUENCE_API_TOKEN: 'mock-token' } }
	);
	if (result.status !== 0) {
		throw new Error(`Could not compute the content hash of ${file}:\n${result.stderr}`);
	}
	return JSON.parse(result.stdout).contentHash;
}

const versionMessage = (hash) => `Updated by confluence-md (hash: ${hash})`;
const unchangedHash = contentHashOf(path.join(root, 'test-fixtures/preview/unchanged.md'));

const pages = {
	201: {
		title: 'Changed page',
		version: { number: 3, message: versionMessage('0000000000000000') },
	},
	202: {
		title: 'Unchanged page',
		version: { number: 5, message: versionMessage(unchangedHash) },
	},
	203: {
		title: 'Edited page',
		version: { number: 6, message: '' },
	},
};

let writes = 0;

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://localhost');
	const send = (status, body) => {
		res.writeHead(status, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify(body));
	};

	if (req.method !== 'GET') {
		writes += 1;
		console.error(`refused write: ${req.method} ${url.pathname}`);
		send(405, { message: 'mock-confluence is read-only' });
		return;
	}

	if (url.pathname === '/__writes') {
		send(200, { writes });
		return;
	}

	const pageMatch = /^\/wiki\/api\/v2\/pages\/(\d+)$/.exec(url.pathname);
	if (pageMatch) {
		const page = pages[pageMatch[1]];
		if (!page) {
			send(404, { message: `Page ${pageMatch[1]} not found` });
			return;
		}
		send(200, {
			id: pageMatch[1],
			title: page.title,
			version: page.version,
			body: { storage: { value: '<p>previously published</p>', representation: 'storage' } },
			_links: {
				base: `http://localhost:${server.address().port}/wiki`,
				webui: `/spaces/DOCS/pages/${pageMatch[1]}`,
			},
		});
		return;
	}

	if (url.pathname === '/wiki/api/v2/spaces') {
		const key = url.searchParams.get('keys');
		send(200, { results: key === 'DOCS' ? [{ id: '999', key: 'DOCS', name: 'Docs' }] : [] });
		return;
	}

	send(404, { message: `No mock for ${url.pathname}` });
});

server.listen(port, '127.0.0.1', () => {
	console.log(`listening ${server.address().port}`);
});
