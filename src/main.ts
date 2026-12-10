/**
 * Main entry point for the confluence-md GitHub Action
 */

import * as fs from 'node:fs';
import * as core from '@actions/core';
import { runSourceExecution, type SourceExecutionResult } from './execution';
import {
	appendJobSummary,
	GitHubApiError,
	getPullRequestContext,
	MAX_COMMENT_LENGTH,
	upsertPullRequestComment,
} from './github';
import { getInputs, getReportingInputs } from './inputs';
import { createActionsLogger, setLogger } from './logger';
import { buildReport, commentMarker, renderMarkdown } from './report';
import type { ActionInputs } from './types';

function setOutputs(values: Record<string, string | number | boolean>): void {
	for (const [name, value] of Object.entries(values)) {
		core.setOutput(name, typeof value === 'string' ? value : value.toString());
	}
}

function printSummary(entries: Record<string, string | number | boolean>): void {
	core.info('');
	core.info('=== Summary ===');
	for (const [label, value] of Object.entries(entries)) {
		core.info(`${label}: ${value}`);
	}
}

/**
 * Write the per-page report to the job summary and, for a preview on a pull
 * request, to a sticky PR comment. Reporting problems never fail the run.
 */
async function reportResults(
	inputs: ActionInputs,
	execution: SourceExecutionResult
): Promise<void> {
	if (inputs.dryRun) return;
	const preview = inputs.preview ?? false;
	const report = buildReport(execution, { preview, source: inputs.source });

	try {
		appendJobSummary(renderMarkdown(report));
	} catch (error) {
		core.warning(`Could not write the job summary: ${errorMessage(error)}`);
	}

	if (!preview) return;
	const { prComment, githubToken } = getReportingInputs();
	if (!prComment) return;

	const context = getPullRequestContext();
	if (!context) {
		core.info('Not a pull request event; skipping the preview comment.');
		return;
	}
	if (!githubToken) {
		core.warning('No github_token available; skipping the preview comment.');
		return;
	}

	const marker = commentMarker(inputs.source);
	const body = renderMarkdown(report, { maxLength: MAX_COMMENT_LENGTH - marker.length - 1 });
	try {
		const result = await upsertPullRequestComment(context, githubToken, marker, body);
		core.info(`Preview comment ${result.action} on pull request #${context.number}.`);
	} catch (error) {
		const hint =
			error instanceof GitHubApiError && (error.status === 403 || error.status === 404)
				? " Grant 'pull-requests: write' to the job (forked pull requests get a read-only token)."
				: '';
		core.warning(`Could not post the preview comment: ${errorMessage(error)}${hint}`);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function run(): Promise<void> {
	try {
		// Initialize logger for GitHub Actions
		setLogger(createActionsLogger());

		// Step 1: Get and validate inputs
		core.info('Reading inputs...');
		const inputs = getInputs();
		if (inputs.dryRun && inputs.preview) {
			core.warning(
				'Both dry_run and preview are set; dry_run wins and Confluence is not contacted.'
			);
			inputs.preview = false;
		}

		// Step 2: Read Markdown file
		core.info(`Reading Markdown source: ${inputs.source}`);
		if (!fs.existsSync(inputs.source)) {
			throw new Error(`Source path not found: ${inputs.source}`);
		}

		// Step 3: Run conversion and update
		const execution = await runSourceExecution(inputs);

		// Step 4: Set outputs
		if (execution.mode === 'single') {
			const { outputs } = execution.result;
			setOutputs({
				page_url: outputs.pageUrl,
				page_id: outputs.pageId,
				version: outputs.version,
				updated: outputs.updated,
				created: outputs.created,
				attachments_uploaded: outputs.attachmentsUploaded,
				content_hash: outputs.contentHash,
			});

			await reportResults(inputs, execution);

			// Summary (only for publish runs; dry run and preview print their own)
			if (!inputs.dryRun && !inputs.preview) {
				printSummary({
					'Page URL': outputs.pageUrl,
					'Page ID': outputs.pageId,
					Version: outputs.version,
					Updated: outputs.updated,
					Created: outputs.created,
					'Attachments uploaded': outputs.attachmentsUploaded,
					'Content hash': outputs.contentHash,
				});
			}
			return;
		}

		const { summary, results, failures, skipped } = execution.result;
		setOutputs({
			page_url: '',
			page_id: '',
			version: '',
			updated: '',
			created: '',
			attachments_uploaded: '',
			content_hash: '',
			total_files: summary.total,
			succeeded_files: summary.succeeded,
			failed_files: summary.failed,
			updated_files: summary.updated,
			attachments_uploaded_total: summary.attachmentsUploaded,
			results_json: JSON.stringify(results),
			failures_json: JSON.stringify(failures),
			skipped_files: summary.skipped,
			skipped_json: JSON.stringify(skipped),
		});

		printSummary({
			'Total files': summary.total,
			Succeeded: summary.succeeded,
			Failed: summary.failed,
			Skipped: summary.skipped,
			Updated: summary.updated,
			'Attachments uploaded': summary.attachmentsUploaded,
		});

		await reportResults(inputs, execution);

		if (failures.length > 0) {
			core.setFailed(`${failures.length} file(s) failed during directory synchronization.`);
		}
	} catch (error) {
		if (error instanceof Error) {
			core.setFailed(error.message);
		} else {
			core.setFailed('An unexpected error occurred');
		}
	}
}

run();
