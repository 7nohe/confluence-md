/**
 * Minimal GitHub integration for the Action: the job summary and a sticky
 * pull request comment. Uses the runner's environment variables
 * (GITHUB_STEP_SUMMARY, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_API_URL,
 * GITHUB_REPOSITORY) so it works on GitHub Enterprise Server too.
 */

import * as fs from 'node:fs';
import { HttpClient } from '@actions/http-client';

/** GitHub rejects comment bodies over 65,536 characters. */
export const MAX_COMMENT_LENGTH = 60000;

/** Append Markdown to the job summary. Does nothing outside GitHub Actions. */
export function appendJobSummary(markdown: string): boolean {
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (!file) return false;
	fs.appendFileSync(file, `${markdown}\n`);
	return true;
}

export interface PullRequestContext {
	apiUrl: string;
	owner: string;
	repo: string;
	number: number;
}

/**
 * The pull request this run belongs to, or undefined when the event is not a
 * pull request (push, workflow_dispatch, ...).
 */
export function getPullRequestContext(
	env: NodeJS.ProcessEnv = process.env
): PullRequestContext | undefined {
	const eventName = env.GITHUB_EVENT_NAME;
	if (eventName !== 'pull_request' && eventName !== 'pull_request_target') return undefined;
	const eventPath = env.GITHUB_EVENT_PATH;
	const repository = env.GITHUB_REPOSITORY;
	if (!eventPath || !repository || !fs.existsSync(eventPath)) return undefined;

	const event = JSON.parse(fs.readFileSync(eventPath, 'utf-8')) as {
		pull_request?: { number?: number };
		number?: number;
	};
	const number = event.pull_request?.number ?? event.number;
	const [owner, repo] = repository.split('/');
	if (!number || !owner || !repo) return undefined;

	return {
		apiUrl: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
		owner,
		repo,
		number,
	};
}

export class GitHubApiError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
		this.name = 'GitHubApiError';
	}
}

interface IssueComment {
	id: number;
	body?: string;
}

/**
 * Create the pull request comment that carries `marker`, or update it if a
 * previous run already posted one, so each push edits a single comment.
 */
export async function upsertPullRequestComment(
	context: PullRequestContext,
	token: string,
	marker: string,
	body: string,
	http: HttpClient = new HttpClient('confluence-md')
): Promise<{ action: 'created' | 'updated'; id: number }> {
	const headers = {
		Authorization: `Bearer ${token}`,
		Accept: 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28',
		'Content-Type': 'application/json',
	};
	const base = `${context.apiUrl}/repos/${context.owner}/${context.repo}`;
	const fullBody = `${marker}\n${body}`;

	const request = async <T>(method: string, url: string, data?: unknown): Promise<T> => {
		const response = await http.request(
			method,
			url,
			data === undefined ? null : JSON.stringify(data),
			headers
		);
		const text = await response.readBody();
		const status = response.message.statusCode ?? 0;
		if (status < 200 || status >= 300) {
			let detail = text;
			try {
				detail = (JSON.parse(text) as { message?: string }).message ?? text;
			} catch {
				// keep raw text
			}
			throw new GitHubApiError(status, `GitHub API ${method} ${url} failed (${status}): ${detail}`);
		}
		return (text ? JSON.parse(text) : undefined) as T;
	};

	let existing: IssueComment | undefined;
	for (let page = 1; page <= 20 && !existing; page++) {
		const comments = await request<IssueComment[]>(
			'GET',
			`${base}/issues/${context.number}/comments?per_page=100&page=${page}`
		);
		existing = comments.find((comment) => comment.body?.startsWith(marker));
		if (comments.length < 100) break;
	}

	if (existing) {
		await request('PATCH', `${base}/issues/comments/${existing.id}`, { body: fullBody });
		return { action: 'updated', id: existing.id };
	}
	const created = await request<IssueComment>('POST', `${base}/issues/${context.number}/comments`, {
		body: fullBody,
	});
	return { action: 'created', id: created.id };
}
