import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVersionMessage, decidePageUpdate, runConversion } from '../src/core';
import type { ActionInputs, ConfluencePage } from '../src/types';

vi.mock('../src/confluence/client', () => ({
	ConfluenceClient: vi.fn(
		class {
			get = vi.fn();
			put = vi.fn();
			post = vi.fn();
			postMultipart = vi.fn();
		}
	),
}));

vi.mock('../src/confluence/pages', () => ({
	getPage: vi.fn(),
	updatePage: vi.fn(),
	createPage: vi.fn(),
	resolveSpaceId: vi.fn(),
	buildPageUrl: vi.fn(() => 'https://example.atlassian.net/wiki/spaces/DOC/pages/1'),
}));

vi.mock('../src/confluence/attachments', () => ({
	uploadAttachments: vi.fn(),
}));

import { uploadAttachments } from '../src/confluence/attachments';
import { createPage, getPage, resolveSpaceId, updatePage } from '../src/confluence/pages';

const baseInputs: ActionInputs = {
	confluenceBaseUrl: 'https://example.atlassian.net',
	email: 'user@example.com',
	apiToken: 'token',
	source: 'docs/page.md',
	attachmentsBase: '.',
	frontmatterPageIdKey: 'confluence_page_id',
	imageMode: 'upload',
	downloadRemoteImages: false,
	mermaidMacro: 'mermaid',
	skipIfUnchanged: true,
	dryRun: false,
	preview: true,
	exclude: [],
	notifyWatchers: false,
	userAgent: 'test-agent',
};

function page(overrides: Partial<ConfluencePage> = {}): ConfluencePage {
	return {
		id: '1',
		title: 'Page',
		version: { number: 3, message: buildVersionMessage('0000000000000000') },
		body: { storage: { value: '<p>old</p>', representation: 'storage' } },
		...overrides,
	};
}

/** Content hash that runConversion computes for `markdown`. */
async function hashOf(markdown: string): Promise<string> {
	const result = await runConversion({
		inputs: { ...baseInputs, dryRun: true, preview: false },
		markdownContent: markdown,
		frontmatter: {},
		pageTarget: { mode: 'update', pageId: '1' },
	});
	return result.outputs.contentHash;
}

describe('decidePageUpdate', () => {
	const options = { storage: '<p>new</p>', contentHash: 'abc', skipIfUnchanged: true };

	it('updates when content differs', () => {
		expect(decidePageUpdate(page(), options).update).toBe(true);
	});

	it('treats a matching hash in the version message as unchanged, even if storage was re-serialized', () => {
		const decision = decidePageUpdate(
			page({ version: { number: 3, message: buildVersionMessage('abc') } }),
			options
		);
		expect(decision.update).toBe(false);
		expect(decision.editedInConfluence).toBe(false);
	});

	it('treats identical storage as unchanged', () => {
		const decision = decidePageUpdate(
			page({ body: { storage: { value: '<p>new</p>', representation: 'storage' } } }),
			options
		);
		expect(decision.update).toBe(false);
	});

	it('always updates when skipIfUnchanged is false', () => {
		const decision = decidePageUpdate(
			page({ version: { number: 3, message: buildVersionMessage('abc') } }),
			{ ...options, skipIfUnchanged: false }
		);
		expect(decision.update).toBe(true);
	});

	it('updates when only the title changes', () => {
		const decision = decidePageUpdate(
			page({ version: { number: 3, message: buildVersionMessage('abc') } }),
			{ ...options, titleOverride: 'New title' }
		);
		expect(decision).toMatchObject({ update: true, titleChanged: true, title: 'New title' });
	});

	it('flags a latest version not written by confluence-md', () => {
		const decision = decidePageUpdate(page({ version: { number: 4, message: '' } }), options);
		expect(decision.editedInConfluence).toBe(true);
	});

	it('does not flag version 1 (a page confluence-md created has no version message)', () => {
		const decision = decidePageUpdate(page({ version: { number: 1 } }), options);
		expect(decision.editedInConfluence).toBe(false);
	});
});

describe('runConversion in preview mode', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('reports a new page after checking the space, without creating it', async () => {
		vi.mocked(resolveSpaceId).mockResolvedValue('999');

		const result = await runConversion({
			inputs: { ...baseInputs, spaceKey: 'DOC' },
			markdownContent: '# Fresh page',
			frontmatter: {},
			pageTarget: { mode: 'create', spaceKey: 'DOC' },
		});

		expect(resolveSpaceId).toHaveBeenCalledWith(expect.anything(), 'DOC');
		expect(createPage).not.toHaveBeenCalled();
		expect(result.outputs.created).toBe(false);
		expect(result.outputs.title).toBe('Fresh page');
		expect(result.outputs.preview).toEqual({
			status: 'create',
			titleChanged: false,
			editedInConfluence: false,
		});
	});

	it('reports an update and never writes', async () => {
		vi.mocked(getPage).mockResolvedValue(page());

		const result = await runConversion({
			inputs: baseInputs,
			markdownContent: '# Changed',
			frontmatter: {},
			pageTarget: { mode: 'update', pageId: '1' },
		});

		expect(result.outputs.preview?.status).toBe('update');
		expect(result.outputs.updated).toBe(false);
		expect(result.outputs.version).toBe(3);
		expect(updatePage).not.toHaveBeenCalled();
		expect(uploadAttachments).not.toHaveBeenCalled();
	});

	it('reports unchanged when the last publish carried the same hash', async () => {
		const markdown = '# Same';
		const hash = await hashOf(markdown);
		vi.mocked(getPage).mockResolvedValue(
			page({ version: { number: 5, message: buildVersionMessage(hash) } })
		);

		const result = await runConversion({
			inputs: baseInputs,
			markdownContent: markdown,
			frontmatter: {},
			pageTarget: { mode: 'update', pageId: '1' },
		});

		expect(result.outputs.preview).toMatchObject({
			status: 'unchanged',
			editedInConfluence: false,
		});
	});

	it('warns that edits made in Confluence would be overwritten', async () => {
		vi.mocked(getPage).mockResolvedValue(page({ version: { number: 7, message: 'typo fix' } }));

		const result = await runConversion({
			inputs: baseInputs,
			markdownContent: '# Changed',
			frontmatter: {},
			pageTarget: { mode: 'update', pageId: '1' },
		});

		expect(result.outputs.preview).toMatchObject({ status: 'update', editedInConfluence: true });
	});

	it('reports a title change with the current title', async () => {
		vi.mocked(getPage).mockResolvedValue(page({ title: 'Old title' }));

		const result = await runConversion({
			inputs: { ...baseInputs, titleOverride: 'New title' },
			markdownContent: '# Body',
			frontmatter: {},
			pageTarget: { mode: 'update', pageId: '1' },
		});

		expect(result.outputs.title).toBe('New title');
		expect(result.outputs.preview).toMatchObject({
			status: 'update',
			titleChanged: true,
			currentTitle: 'Old title',
		});
	});
});

describe('publish uses the same decision as preview', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('skips the update when the last version carries the same hash', async () => {
		const markdown = '# Same';
		const hash = await hashOf(markdown);
		vi.mocked(getPage).mockResolvedValue(
			page({ version: { number: 5, message: buildVersionMessage(hash) } })
		);

		const result = await runConversion({
			inputs: { ...baseInputs, preview: false },
			markdownContent: markdown,
			frontmatter: {},
			pageTarget: { mode: 'update', pageId: '1' },
		});

		expect(result.outputs.updated).toBe(false);
		expect(updatePage).not.toHaveBeenCalled();
	});

	it('writes the content hash into the version message', async () => {
		vi.mocked(getPage).mockResolvedValue(page());
		vi.mocked(updatePage).mockResolvedValue(page({ version: { number: 4 } }));
		vi.mocked(uploadAttachments).mockResolvedValue(0);

		const result = await runConversion({
			inputs: { ...baseInputs, preview: false },
			markdownContent: '# Changed',
			frontmatter: {},
			pageTarget: { mode: 'update', pageId: '1' },
		});

		expect(updatePage).toHaveBeenCalledWith(
			expect.anything(),
			'1',
			'Page',
			expect.any(String),
			3,
			buildVersionMessage(result.outputs.contentHash)
		);
	});
});
