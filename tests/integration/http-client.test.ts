/**
 * Integration tests that exercise the real @actions/http-client against a local
 * HTTP server (no mocks), so dependency upgrades that change request/response
 * behavior are caught.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uploadAttachments } from '../../src/confluence/attachments';
import { ConfluenceClient } from '../../src/confluence/client';

interface RecordedRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
}

type Handler = (req: RecordedRequest, res: http.ServerResponse) => void;

let server: http.Server;
let baseUrl: string;
let requests: RecordedRequest[];
let handler: Handler;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify(body));
}

beforeAll(async () => {
	server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const recorded: RecordedRequest = {
				method: req.method ?? '',
				url: req.url ?? '',
				headers: req.headers,
				body: Buffer.concat(chunks),
			};
			requests.push(recorded);
			handler(recorded, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
	requests = [];
	handler = (_req, res) => sendJson(res, 200, {});
});

function createClient(): ConfluenceClient {
	return new ConfluenceClient({
		baseUrl,
		email: 'user@example.com',
		apiToken: 'secret-token',
		userAgent: 'confluence-md-test/1.0',
	});
}

const expectedAuth = `Basic ${Buffer.from('user@example.com:secret-token').toString('base64')}`;

describe('ConfluenceClient with real @actions/http-client', () => {
	it('sends GET with auth, user agent and JSON headers, and parses the JSON body', async () => {
		handler = (_req, res) => sendJson(res, 200, { id: '123', title: 'Hello' });

		const result = await createClient().get<{ id: string; title: string }>(
			'/wiki/api/v2/pages/123'
		);

		expect(result).toEqual({ id: '123', title: 'Hello' });
		expect(requests).toHaveLength(1);
		const [req] = requests;
		expect(req.method).toBe('GET');
		expect(req.url).toBe('/wiki/api/v2/pages/123');
		expect(req.headers.authorization).toBe(expectedAuth);
		// On GitHub Actions runners, http-client appends the orchestration ID.
		expect(req.headers['user-agent']).toMatch(
			/^confluence-md-test\/1\.0( actions_orchestration_id\/[a-z0-9_.-]+)?$/i
		);
		expect(req.headers.accept).toBe('application/json');
	});

	it('sends POST and PUT with a JSON body', async () => {
		handler = (req, res) => sendJson(res, 200, { echoed: JSON.parse(req.body.toString()) });
		const client = createClient();

		const posted = await client.post<{ echoed: unknown }>('/wiki/api/v2/pages', { title: 'New' });
		const put = await client.put<{ echoed: unknown }>('/wiki/api/v2/pages/1', {
			version: { number: 2 },
		});

		expect(posted.echoed).toEqual({ title: 'New' });
		expect(put.echoed).toEqual({ version: { number: 2 } });
		expect(requests.map((r) => r.method)).toEqual(['POST', 'PUT']);
		for (const req of requests) {
			expect(req.headers['content-type']).toBe('application/json');
			expect(req.headers.authorization).toBe(expectedAuth);
		}
	});

	it('preserves non-ASCII characters in JSON bodies', async () => {
		handler = (req, res) => sendJson(res, 200, JSON.parse(req.body.toString('utf-8')));

		const result = await createClient().post<{ title: string }>('/wiki/api/v2/pages', {
			title: '日本語のタイトル 🚀',
		});

		expect(result.title).toBe('日本語のタイトル 🚀');
	});

	it('returns an empty object for an empty response body', async () => {
		handler = (_req, res) => {
			res.writeHead(204);
			res.end();
		};

		await expect(createClient().put('/wiki/api/v2/pages/1', {})).resolves.toEqual({});
	});

	it('throws with the status code and message for error responses', async () => {
		handler = (_req, res) => sendJson(res, 404, { message: 'Page not found' });

		await expect(createClient().get('/wiki/api/v2/pages/999')).rejects.toThrow(
			'HTTP 404: Page not found'
		);
	});

	it('throws with the status code for non-JSON error responses', async () => {
		handler = (_req, res) => {
			res.writeHead(500, { 'Content-Type': 'text/plain' });
			res.end('Internal Server Error');
		};

		await expect(createClient().get('/wiki/api/v2/pages/1')).rejects.toThrow(/^HTTP 500$/);
	});

	it('sends multipart uploads with the file content intact', async () => {
		const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]);
		handler = (_req, res) => sendJson(res, 200, { results: [{ id: 'att1', title: 'image.png' }] });

		const result = await createClient().postMultipart<{ results: { id: string }[] }>(
			'/wiki/rest/api/content/1/child/attachment',
			'image.png',
			content,
			'image/png'
		);

		expect(result.results[0].id).toBe('att1');
		const [req] = requests;
		expect(req.method).toBe('POST');
		expect(req.headers.authorization).toBe(expectedAuth);
		expect(req.headers['x-atlassian-token']).toBe('no-check');
		const contentType = req.headers['content-type'] ?? '';
		const boundary = contentType.match(/^multipart\/form-data; boundary=(.+)$/)?.[1];
		expect(boundary).toBeTruthy();
		expect(Number(req.headers['content-length'])).toBe(req.body.length);

		const header = Buffer.from(
			`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n`
		);
		const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
		expect(req.body.equals(Buffer.concat([header, content, footer]))).toBe(true);
	});
});

describe('uploadAttachments with real @actions/http-client', () => {
	it('downloads a remote image as binary and uploads the same bytes', async () => {
		// Every byte value, to catch any text decoding of the binary download
		const imageBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

		handler = (req, res) => {
			if (req.url === '/images/logo.png') {
				res.writeHead(200, { 'Content-Type': 'image/png' });
				res.end(imageBytes);
				return;
			}
			if (
				req.method === 'GET' &&
				req.url.startsWith('/wiki/rest/api/content/42/child/attachment')
			) {
				sendJson(res, 200, { results: [] });
				return;
			}
			if (req.method === 'POST' && req.url === '/wiki/rest/api/content/42/child/attachment') {
				sendJson(res, 200, { results: [{ id: 'att1', title: 'logo.png' }] });
				return;
			}
			sendJson(res, 404, { message: `Unexpected ${req.method} ${req.url}` });
		};

		const count = await uploadAttachments(
			createClient(),
			'42',
			[{ src: `${baseUrl}/images/logo.png`, isRemote: true, attachmentFilename: 'logo.png' }],
			process.cwd()
		);

		expect(count).toBe(1);
		const upload = requests.find((r) => r.method === 'POST');
		expect(upload).toBeDefined();
		expect(upload?.body.includes(imageBytes)).toBe(true);
	});

	it('skips an image whose download fails without throwing', async () => {
		handler = (_req, res) => {
			res.writeHead(404);
			res.end();
		};

		const count = await uploadAttachments(
			createClient(),
			'42',
			[{ src: `${baseUrl}/missing.png`, isRemote: true, attachmentFilename: 'missing.png' }],
			process.cwd()
		);

		expect(count).toBe(0);
		expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
	});
});
