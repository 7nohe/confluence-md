import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HttpClient } from '@actions/http-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	appendJobSummary,
	GitHubApiError,
	getPullRequestContext,
	type PullRequestContext,
	upsertPullRequestComment,
} from '../src/github';

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'confluence-md-github-'));
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

describe('appendJobSummary', () => {
	it('appends to GITHUB_STEP_SUMMARY', () => {
		const file = path.join(tmpDir, 'summary.md');
		vi.stubEnv('GITHUB_STEP_SUMMARY', file);
		expect(appendJobSummary('# one')).toBe(true);
		expect(appendJobSummary('# two')).toBe(true);
		expect(fs.readFileSync(file, 'utf-8')).toBe('# one\n# two\n');
	});

	it('does nothing outside GitHub Actions', () => {
		vi.stubEnv('GITHUB_STEP_SUMMARY', '');
		expect(appendJobSummary('# one')).toBe(false);
	});
});

describe('getPullRequestContext', () => {
	function writeEvent(event: unknown): string {
		const file = path.join(tmpDir, 'event.json');
		fs.writeFileSync(file, JSON.stringify(event));
		return file;
	}

	it('reads the pull request number from the event payload', () => {
		const context = getPullRequestContext({
			GITHUB_EVENT_NAME: 'pull_request',
			GITHUB_EVENT_PATH: writeEvent({ pull_request: { number: 42 } }),
			GITHUB_REPOSITORY: 'octo/docs',
			GITHUB_API_URL: 'https://ghe.example.com/api/v3/',
		});
		expect(context).toEqual({
			apiUrl: 'https://ghe.example.com/api/v3',
			owner: 'octo',
			repo: 'docs',
			number: 42,
		});
	});

	it('returns undefined for non pull request events', () => {
		expect(
			getPullRequestContext({
				GITHUB_EVENT_NAME: 'push',
				GITHUB_EVENT_PATH: writeEvent({}),
				GITHUB_REPOSITORY: 'octo/docs',
			})
		).toBeUndefined();
	});
});

describe('upsertPullRequestComment', () => {
	const context: PullRequestContext = {
		apiUrl: 'https://api.github.com',
		owner: 'octo',
		repo: 'docs',
		number: 7,
	};
	const marker = '<!-- confluence-md-preview source="docs" -->';

	function fakeHttp(responses: Array<{ status: number; body: unknown }>) {
		const calls: Array<{ method: string; url: string; data: string | null }> = [];
		const http = {
			request: vi.fn(async (method: string, url: string, data: string | null) => {
				calls.push({ method, url, data });
				const next = responses.shift();
				if (!next) throw new Error(`unexpected request ${method} ${url}`);
				return {
					message: { statusCode: next.status },
					readBody: async () => (next.body === undefined ? '' : JSON.stringify(next.body)),
				};
			}),
		};
		return { http: http as unknown as HttpClient, calls };
	}

	it('creates a comment when none carries the marker', async () => {
		const { http, calls } = fakeHttp([
			{ status: 200, body: [{ id: 1, body: 'unrelated' }] },
			{ status: 201, body: { id: 99 } },
		]);

		const result = await upsertPullRequestComment(context, 'tok', marker, 'table', http);

		expect(result).toEqual({ action: 'created', id: 99 });
		expect(calls[1]).toEqual({
			method: 'POST',
			url: 'https://api.github.com/repos/octo/docs/issues/7/comments',
			data: JSON.stringify({ body: `${marker}\ntable` }),
		});
	});

	it('updates the existing comment, looking past the first page', async () => {
		const firstPage = Array.from({ length: 100 }, (_, i) => ({ id: i, body: 'other' }));
		const { http, calls } = fakeHttp([
			{ status: 200, body: firstPage },
			{ status: 200, body: [{ id: 555, body: `${marker}\nold` }] },
			{ status: 200, body: { id: 555 } },
		]);

		const result = await upsertPullRequestComment(context, 'tok', marker, 'new', http);

		expect(result).toEqual({ action: 'updated', id: 555 });
		expect(calls[1].url).toContain('page=2');
		expect(calls[2].method).toBe('PATCH');
		expect(calls[2].url).toBe('https://api.github.com/repos/octo/docs/issues/comments/555');
	});

	it('raises GitHubApiError with the status code', async () => {
		const { http } = fakeHttp([
			{ status: 200, body: [] },
			{ status: 403, body: { message: 'Resource not accessible by integration' } },
		]);

		const error = await upsertPullRequestComment(context, 'tok', marker, 'x', http).catch(
			(e: unknown) => e
		);
		expect(error).toBeInstanceOf(GitHubApiError);
		expect((error as GitHubApiError).status).toBe(403);
		expect((error as GitHubApiError).message).toContain('Resource not accessible by integration');
	});
});
