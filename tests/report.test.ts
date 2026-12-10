import { describe, expect, it } from 'vitest';
import type { SourceExecutionResult } from '../src/execution';
import { buildReport, commentMarker, renderMarkdown, renderText } from '../src/report';

const multiPreview: SourceExecutionResult = {
	mode: 'multi',
	result: {
		summary: { total: 5, succeeded: 3, failed: 1, skipped: 1, updated: 0, attachmentsUploaded: 0 },
		results: [
			{
				source: 'docs/b.md',
				pageUrl: 'https://example.atlassian.net/wiki/spaces/DOC/pages/2',
				pageId: '2',
				version: 4,
				updated: false,
				attachmentsUploaded: 0,
				contentHash: 'h2',
				title: 'B | pipes',
				imagesCount: 2,
				preview: {
					status: 'update',
					titleChanged: true,
					currentTitle: 'Old B',
					editedInConfluence: true,
				},
			},
			{
				source: 'docs/a.md',
				pageUrl: '',
				pageId: '',
				version: 0,
				updated: false,
				attachmentsUploaded: 0,
				contentHash: 'h1',
				title: 'A',
				preview: { status: 'create', titleChanged: false, editedInConfluence: false },
			},
			{
				source: 'docs/c.md',
				pageUrl: 'https://example.atlassian.net/wiki/spaces/DOC/pages/3',
				pageId: '3',
				version: 9,
				updated: false,
				attachmentsUploaded: 0,
				contentHash: 'h3',
				title: 'C',
				imagesCount: 1,
				preview: { status: 'unchanged', titleChanged: false, editedInConfluence: false },
			},
		],
		skipped: [{ source: 'docs/d.md', reason: 'Page ID not found.' }],
		failures: [{ source: 'docs/e.md', error: 'Request failed\nwith 404' }],
	},
};

describe('buildReport', () => {
	it('builds preview rows sorted by file, including skipped and failed files', () => {
		const report = buildReport(multiPreview, { preview: true, source: 'docs' });

		expect(report.rows.map((row) => [row.source, row.status])).toEqual([
			['docs/a.md', 'create'],
			['docs/b.md', 'update'],
			['docs/c.md', 'unchanged'],
			['docs/d.md', 'skipped'],
			['docs/e.md', 'failed'],
		]);
		expect(report.rows[0].pageUrl).toBeUndefined();
		expect(report.rows[1].notes).toEqual([
			'Title: "Old B" → "B | pipes"',
			'⚠️ Last edited in Confluence; publishing overwrites those edits',
			'2 images',
		]);
		// Image counts are noise for pages that do not change.
		expect(report.rows[2].notes).toEqual([]);
	});

	it('reports publish results from a single-file run', () => {
		const report = buildReport(
			{
				mode: 'single',
				result: {
					outputs: {
						pageUrl: 'https://example.atlassian.net/wiki/x',
						pageId: '1',
						version: 2,
						updated: true,
						created: false,
						attachmentsUploaded: 0,
						contentHash: 'h',
						title: 'T',
					},
				},
			},
			{ preview: false, source: 'docs/page.md' }
		);

		expect(report.rows).toEqual([
			{
				source: 'docs/page.md',
				title: 'T',
				pageUrl: 'https://example.atlassian.net/wiki/x',
				status: 'updated',
				notes: [],
			},
		]);
	});
});

describe('renderMarkdown', () => {
	it('renders a table with escaped cells and linked pages', () => {
		const markdown = renderMarkdown(buildReport(multiPreview, { preview: true, source: 'docs' }));

		expect(markdown).toContain('### Confluence preview');
		expect(markdown).toContain('Nothing has been changed in Confluence yet.');
		expect(markdown).toContain('| `docs/a.md` | A | 🆕 Will create |');
		expect(markdown).toContain(
			'[B \\| pipes](<https://example.atlassian.net/wiki/spaces/DOC/pages/2>) | ✏️ Will update |'
		);
		expect(markdown).toContain('Request failed with 404');
		expect(markdown).not.toContain('Request failed\nwith');
		expect(markdown).toContain('🆕 Will create: 1');
	});

	it('truncates whole rows to fit a length limit', () => {
		const report = buildReport(multiPreview, { preview: true, source: 'docs' });
		const full = renderMarkdown(report);
		const truncated = renderMarkdown(report, { maxLength: full.length - 50 });

		expect(truncated.length).toBeLessThanOrEqual(full.length - 50);
		expect(truncated).toMatch(/…and \d+ more file\(s\)/);
		expect(truncated).toContain('| File | Page | Result | Notes |');
	});

	it('uses a publish heading outside preview', () => {
		const markdown = renderMarkdown({ preview: false, rows: [] });
		expect(markdown).toContain('### Confluence publish results');
		expect(markdown).toContain('No Markdown files were processed.');
	});
});

describe('renderText', () => {
	it('prints one line per file plus counts', () => {
		const text = renderText(buildReport(multiPreview, { preview: true, source: 'docs' }));
		expect(text.split('\n')[0]).toBe('=== Preview ===');
		expect(text).toContain('🆕 Will create  docs/a.md -> A');
		expect(text).toContain('❌ Failed: 1');
	});
});

describe('commentMarker', () => {
	it('is keyed by source and cannot close the HTML comment early', () => {
		expect(commentMarker('docs')).toBe('<!-- confluence-md-preview source="docs" -->');
		expect(commentMarker('a-->b')).not.toContain('a-->b');
	});
});
