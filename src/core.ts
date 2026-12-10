/**
 * Core business logic for confluence-md
 * This module is shared between GitHub Actions and CLI entry points
 */

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { uploadAttachments } from './confluence/attachments';
import { ConfluenceClient } from './confluence/client';
import { buildPageUrl, createPage, getPage, resolveSpaceId, updatePage } from './confluence/pages';
import { convertMarkdown } from './converter';
import { extractFirstH1, getTitleFromFrontmatter } from './frontmatter';
import { getLogger } from './logger';
import type {
	ActionInputs,
	ActionOutputs,
	ConfluencePage,
	ImageReference,
	PageTarget,
	PreviewInfo,
} from './types';

/** Prefix of the version message confluence-md writes on every update. */
const VERSION_MESSAGE_PREFIX = 'Updated by confluence-md';
const VERSION_MESSAGE_HASH = /^Updated by confluence-md \(hash: ([0-9a-f]+)\)/;

export function buildVersionMessage(contentHash: string): string {
	return `${VERSION_MESSAGE_PREFIX} (hash: ${contentHash})`;
}

export interface PageUpdateDecision {
	/** Whether a publish writes a new version of the page. */
	update: boolean;
	title: string;
	titleChanged: boolean;
	/** The latest version was not written by confluence-md (see PreviewInfo). */
	editedInConfluence: boolean;
}

/**
 * Decide whether publishing `storage` to `page` writes a new version.
 *
 * Shared by publish and preview so both make the same call. The content is
 * unchanged when the latest version message carries the same content hash
 * (Confluence may re-serialize stored XML, so the hash is the reliable signal)
 * or when the stored body is byte-identical. A title change always updates,
 * and `skipIfUnchanged: false` always updates.
 */
export function decidePageUpdate(
	page: ConfluencePage,
	options: {
		storage: string;
		contentHash: string;
		titleOverride?: string;
		skipIfUnchanged: boolean;
	}
): PageUpdateDecision {
	const title = options.titleOverride || page.title;
	const titleChanged = title !== page.title;
	const message = page.version.message || '';
	const lastHash = VERSION_MESSAGE_HASH.exec(message)?.[1];
	const currentStorage = page.body?.storage?.value || '';
	const contentUnchanged = lastHash === options.contentHash || currentStorage === options.storage;
	// Version 1 has no message even when confluence-md created the page, so only
	// later versions can tell that someone else made the latest edit.
	const editedInConfluence = page.version.number > 1 && !message.startsWith(VERSION_MESSAGE_PREFIX);

	return {
		update: !options.skipIfUnchanged || !contentUnchanged || titleChanged,
		title,
		titleChanged,
		editedInConfluence,
	};
}

export interface RunOptions {
	inputs: ActionInputs;
	markdownContent: string;
	frontmatter: Record<string, unknown>;
	pageTarget: PageTarget;
}

export interface RunResult {
	outputs: ActionOutputs;
	storage?: string;
	imagesCount?: number;
}

interface ConversionContext {
	client: ConfluenceClient;
	inputs: ActionInputs;
	storage: string;
	images: ImageReference[];
	contentHash: string;
}

/**
 * Priority: titleOverride > frontmatter title > first H1 > filename (without extension)
 */
function resolveTitle(
	inputs: ActionInputs,
	frontmatter: Record<string, unknown>,
	markdownContent: string
): string {
	return (
		inputs.titleOverride ||
		getTitleFromFrontmatter(frontmatter) ||
		extractFirstH1(markdownContent) ||
		path.basename(inputs.source, path.extname(inputs.source))
	);
}

async function uploadImagesIfAny(
	client: ConfluenceClient,
	pageId: string,
	images: ImageReference[],
	attachmentsBase: string
): Promise<number> {
	if (images.length === 0) return 0;
	const logger = getLogger();
	logger.info(`Uploading ${images.length} image(s)...`);
	const count = await uploadAttachments(client, pageId, images, attachmentsBase);
	logger.info(`Uploaded ${count} attachment(s).`);
	return count;
}

/**
 * Run the markdown to confluence conversion and update
 */
export async function runConversion(options: RunOptions): Promise<RunResult> {
	const logger = getLogger();
	const { inputs, markdownContent, frontmatter, pageTarget } = options;

	if (pageTarget.mode === 'update') {
		logger.info(`Target page ID: ${pageTarget.pageId}`);
	} else {
		logger.info(`Target space: ${pageTarget.spaceKey} (create mode)`);
	}

	logger.info('Converting Markdown to Confluence storage format...');
	const { storage, images } = convertMarkdown(markdownContent, {
		attachmentsBase: inputs.attachmentsBase,
		imageMode: inputs.imageMode,
		downloadRemoteImages: inputs.downloadRemoteImages,
		mermaidMacro: inputs.mermaidMacro,
	});

	const contentHash = crypto.createHash('sha256').update(storage).digest('hex').substring(0, 16);
	logger.info(`Content hash: ${contentHash}`);

	if (inputs.dryRun) {
		return runDryRun(inputs, pageTarget, storage, images.length, contentHash);
	}

	const client = new ConfluenceClient({
		baseUrl: inputs.confluenceBaseUrl,
		email: inputs.email,
		apiToken: inputs.apiToken,
		userAgent: inputs.userAgent,
	});

	const ctx: ConversionContext = { client, inputs, storage, images, contentHash };

	if (inputs.preview) {
		return runPreview(ctx, frontmatter, markdownContent, pageTarget);
	}

	if (pageTarget.mode === 'create') {
		return runCreateMode(ctx, frontmatter, markdownContent, pageTarget);
	}

	return runUpdateMode(ctx, pageTarget.pageId);
}

function runDryRun(
	inputs: ActionInputs,
	pageTarget: PageTarget,
	storage: string,
	imagesCount: number,
	contentHash: string
): RunResult {
	const logger = getLogger();
	logger.info('Dry run mode - skipping API calls.');
	logger.info('Generated storage format:');
	logger.info(storage);

	const pageId = pageTarget.mode === 'update' ? pageTarget.pageId : 'NEW';
	const created = pageTarget.mode === 'create';

	const outputs: ActionOutputs = {
		pageUrl: `${inputs.confluenceBaseUrl}/wiki/spaces/~/pages/${pageId}`,
		pageId,
		version: 0,
		updated: false,
		created,
		attachmentsUploaded: 0,
		contentHash,
	};

	logger.info('');
	logger.info('=== Summary (Dry Run) ===');
	logger.info(`Mode: ${pageTarget.mode}`);
	logger.info(`Page ID: ${outputs.pageId}`);
	logger.info(`Content hash: ${outputs.contentHash}`);
	logger.info(`Images found: ${imagesCount}`);
	if (pageTarget.mode === 'create') {
		logger.info(`Would create page in space: ${pageTarget.spaceKey}`);
	}

	return { outputs, storage, imagesCount };
}

/**
 * Read-only preview: report what a publish would do without writing anything.
 * Reads the target page (update) or resolves the space (create), so missing
 * pages, spaces and permissions surface in the pull request rather than after
 * the merge.
 */
async function runPreview(
	ctx: ConversionContext,
	frontmatter: Record<string, unknown>,
	markdownContent: string,
	pageTarget: PageTarget
): Promise<RunResult> {
	const logger = getLogger();
	const { client, inputs, storage, images, contentHash } = ctx;
	logger.info('Preview mode - reading Confluence only, no changes will be made.');

	if (pageTarget.mode === 'create') {
		const title = resolveTitle(inputs, frontmatter, markdownContent);
		await resolveSpaceId(client, pageTarget.spaceKey);
		const preview: PreviewInfo = {
			status: 'create',
			titleChanged: false,
			editedInConfluence: false,
		};
		logger.info(`Would create page "${title}" in space ${pageTarget.spaceKey}.`);
		return {
			outputs: {
				pageUrl: '',
				pageId: '',
				version: 0,
				updated: false,
				created: false,
				attachmentsUploaded: 0,
				contentHash,
				title,
				imagesCount: images.length,
				preview,
			},
			imagesCount: images.length,
		};
	}

	const currentPage = await getPage(client, pageTarget.pageId);
	const decision = decidePageUpdate(currentPage, {
		storage,
		contentHash,
		titleOverride: inputs.titleOverride,
		skipIfUnchanged: inputs.skipIfUnchanged,
	});
	const preview: PreviewInfo = {
		status: decision.update ? 'update' : 'unchanged',
		titleChanged: decision.titleChanged,
		currentTitle: currentPage.title,
		editedInConfluence: decision.update && decision.editedInConfluence,
	};
	logger.info(
		decision.update
			? `Would update page ${pageTarget.pageId} to version ${currentPage.version.number + 1}.`
			: `Page ${pageTarget.pageId} is unchanged.`
	);
	if (preview.editedInConfluence) {
		logger.warning(
			`Page ${pageTarget.pageId} was last edited outside confluence-md; publishing will overwrite those edits.`
		);
	}

	return {
		outputs: {
			pageUrl: buildPageUrl(inputs.confluenceBaseUrl, currentPage),
			pageId: pageTarget.pageId,
			version: currentPage.version.number,
			updated: false,
			created: false,
			attachmentsUploaded: 0,
			contentHash,
			title: decision.title,
			imagesCount: images.length,
			preview,
		},
		imagesCount: images.length,
	};
}

async function runCreateMode(
	ctx: ConversionContext,
	frontmatter: Record<string, unknown>,
	markdownContent: string,
	pageTarget: { mode: 'create'; spaceKey: string; parentPageId?: string }
): Promise<RunResult> {
	const logger = getLogger();
	const { client, inputs, storage, images, contentHash } = ctx;

	const title = resolveTitle(inputs, frontmatter, markdownContent);
	logger.info(`Page title: ${title}`);

	const spaceId = await resolveSpaceId(client, pageTarget.spaceKey);
	const createdPage = await createPage(client, title, spaceId, storage, pageTarget.parentPageId);
	const attachmentsUploaded = await uploadImagesIfAny(
		client,
		createdPage.id,
		images,
		inputs.attachmentsBase
	);

	const outputs: ActionOutputs = {
		pageUrl: buildPageUrl(inputs.confluenceBaseUrl, createdPage),
		pageId: createdPage.id,
		version: createdPage.version.number,
		updated: false,
		created: true,
		attachmentsUploaded,
		contentHash,
		title,
		imagesCount: images.length,
	};

	return { outputs, imagesCount: images.length };
}

async function runUpdateMode(ctx: ConversionContext, pageId: string): Promise<RunResult> {
	const logger = getLogger();
	const { client, inputs, storage, images, contentHash } = ctx;

	logger.info('Fetching current page...');
	const currentPage = await getPage(client, pageId);
	const currentVersion = currentPage.version.number;
	const decision = decidePageUpdate(currentPage, {
		storage,
		contentHash,
		titleOverride: inputs.titleOverride,
		skipIfUnchanged: inputs.skipIfUnchanged,
	});
	const { title, update: updated } = decision;
	let attachmentsUploaded = 0;

	if (updated) {
		attachmentsUploaded = await uploadImagesIfAny(client, pageId, images, inputs.attachmentsBase);
		await updatePage(
			client,
			pageId,
			title,
			storage,
			currentVersion,
			buildVersionMessage(contentHash)
		);
	} else {
		logger.info('Content unchanged, skipping update.');
	}

	const pageUrl = buildPageUrl(inputs.confluenceBaseUrl, currentPage);
	const finalVersion = updated ? currentVersion + 1 : currentVersion;

	const outputs: ActionOutputs = {
		pageUrl,
		pageId,
		version: finalVersion,
		updated,
		created: false,
		attachmentsUploaded,
		contentHash,
		title,
		imagesCount: images.length,
	};

	return { outputs, imagesCount: images.length };
}
