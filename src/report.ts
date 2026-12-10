/**
 * Build a per-page report of a run (preview or publish) for the GitHub job
 * summary, the pull request comment, and the CLI.
 */

import type { SourceExecutionResult } from './execution';
import type { ActionOutputs, PreviewInfo } from './types';

export type ReportStatus =
	| 'create'
	| 'update'
	| 'unchanged'
	| 'created'
	| 'updated'
	| 'skipped'
	| 'failed';

export interface ReportRow {
	source: string;
	title?: string;
	pageUrl?: string;
	status: ReportStatus;
	notes: string[];
}

export interface Report {
	preview: boolean;
	rows: ReportRow[];
}

const STATUS_LABELS: Record<ReportStatus, string> = {
	create: '🆕 Will create',
	update: '✏️ Will update',
	unchanged: '✅ No change',
	created: '🆕 Created',
	updated: '✏️ Updated',
	skipped: '⏭️ Skipped',
	failed: '❌ Failed',
};

/** Marker that identifies the sticky pull request comment for one source. */
export function commentMarker(source: string): string {
	return `<!-- confluence-md-preview source="${source.replace(/-->/g, '--&gt;')}" -->`;
}

export function buildReport(
	execution: SourceExecutionResult,
	options: { preview: boolean; source: string }
): Report {
	const { preview } = options;

	if (execution.mode === 'single') {
		return { preview, rows: [rowFromOutputs(options.source, execution.result.outputs, preview)] };
	}

	const { results, skipped, failures } = execution.result;
	const rows: ReportRow[] = [
		...results.map((item) =>
			rowFromOutputs(
				item.source,
				{
					pageUrl: item.pageUrl,
					updated: item.updated,
					created: item.created ?? false,
					title: item.title,
					imagesCount: item.imagesCount,
					preview: item.preview,
				},
				preview
			)
		),
		...skipped.map((item) => ({
			source: item.source,
			status: 'skipped' as const,
			notes: [item.reason],
		})),
		...failures.map((item) => ({
			source: item.source,
			status: 'failed' as const,
			notes: [item.error],
		})),
	];
	rows.sort((a, b) => a.source.localeCompare(b.source));
	return { preview, rows };
}

function rowFromOutputs(
	source: string,
	outputs: Pick<ActionOutputs, 'pageUrl' | 'updated' | 'created' | 'title' | 'imagesCount'> & {
		preview?: PreviewInfo;
	},
	preview: boolean
): ReportRow {
	const notes: string[] = [];
	let status: ReportStatus;

	if (preview && outputs.preview) {
		status = outputs.preview.status;
		if (outputs.preview.titleChanged && outputs.preview.currentTitle !== undefined) {
			notes.push(`Title: "${outputs.preview.currentTitle}" → "${outputs.title ?? ''}"`);
		}
		if (outputs.preview.editedInConfluence) {
			notes.push('⚠️ Last edited in Confluence; publishing overwrites those edits');
		}
	} else {
		status = outputs.created ? 'created' : outputs.updated ? 'updated' : 'unchanged';
	}

	if (outputs.imagesCount && status !== 'unchanged') {
		notes.push(`${outputs.imagesCount} image${outputs.imagesCount === 1 ? '' : 's'}`);
	}

	return {
		source,
		title: outputs.title,
		pageUrl: outputs.pageUrl || undefined,
		status,
		notes,
	};
}

function countLine(report: Report): string {
	const counts = new Map<ReportStatus, number>();
	for (const row of report.rows) {
		counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
	}
	const parts: string[] = [];
	for (const status of Object.keys(STATUS_LABELS) as ReportStatus[]) {
		const count = counts.get(status);
		if (count) parts.push(`${STATUS_LABELS[status]}: ${count}`);
	}
	return parts.join(' · ');
}

/** Escape a value for a Markdown table cell. */
function cell(value: string): string {
	return value
		.replace(/\\/g, '\\\\')
		.replace(/\|/g, '\\|')
		.replace(/\r?\n/g, ' ')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

function pageCell(row: ReportRow): string {
	const label = cell(row.title || (row.status === 'create' ? '(new page)' : '—'));
	if (!row.pageUrl) return label;
	return `[${label.replace(/[[\]]/g, '\\$&')}](<${row.pageUrl.replace(/[<>\s]/g, encodeURIComponent)}>)`;
}

/**
 * Render the report as GitHub-flavored Markdown.
 * `maxLength` truncates the table (keeping whole rows) for comment size limits.
 */
export function renderMarkdown(
	report: Report,
	options: { heading?: string; footer?: string; maxLength?: number } = {}
): string {
	const heading =
		options.heading ??
		(report.preview ? '### Confluence preview' : '### Confluence publish results');
	const intro = report.preview
		? 'Merging this pull request publishes these pages. Nothing has been changed in Confluence yet.'
		: '';
	const header = ['| File | Page | Result | Notes |', '| --- | --- | --- | --- |'];
	const rows = report.rows.map(
		(row) =>
			`| \`${cell(row.source).replace(/`/g, "'")}\` | ${pageCell(row)} | ${STATUS_LABELS[row.status]} | ${cell(row.notes.join('; '))} |`
	);

	const build = (tableRows: string[], omitted: number): string => {
		const parts = [heading, ''];
		if (intro) parts.push(intro, '');
		parts.push(countLine(report), '');
		if (report.rows.length === 0) {
			parts.push('No Markdown files were processed.');
		} else {
			parts.push(...header, ...tableRows);
			if (omitted > 0) {
				parts.push('', `…and ${omitted} more file(s). See the job summary for the full list.`);
			}
		}
		if (options.footer) parts.push('', options.footer);
		return `${parts.join('\n')}\n`;
	};

	let body = build(rows, 0);
	if (options.maxLength === undefined || body.length <= options.maxLength) {
		return body;
	}
	let kept = rows.length;
	while (kept > 0 && body.length > options.maxLength) {
		kept -= 1;
		body = build(rows.slice(0, kept), rows.length - kept);
	}
	return body;
}

/** Render the report as plain text for the CLI. */
export function renderText(report: Report): string {
	const lines = [report.preview ? '=== Preview ===' : '=== Results ==='];
	for (const row of report.rows) {
		const target = row.pageUrl || row.title || '';
		const notes = row.notes.length > 0 ? ` (${row.notes.join('; ')})` : '';
		lines.push(
			`${STATUS_LABELS[row.status]}  ${row.source}${target ? ` -> ${target}` : ''}${notes}`
		);
	}
	lines.push(countLine(report));
	return lines.join('\n');
}
