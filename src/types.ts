export interface ActionInputs {
	confluenceBaseUrl: string;
	pageId?: string;
	spaceKey?: string;
	parentPageId?: string;
	writePageId?: boolean;
	email: string;
	apiToken: string;
	source: string;
	attachmentsBase: string;
	attachmentsBaseProvided?: boolean;
	titleOverride?: string;
	frontmatterPageIdKey: string;
	imageMode: 'upload' | 'external';
	downloadRemoteImages: boolean;
	mermaidMacro: string;
	skipIfUnchanged: boolean;
	dryRun: boolean;
	/** Read-only preview: query Confluence to report what a publish would do, never write. */
	preview?: boolean;
	exclude: string[];
	notifyWatchers: boolean;
	userAgent: string;
}

export interface FrontmatterResult {
	data: Record<string, unknown>;
	content: string;
}

export interface ImageReference {
	src: string;
	alt?: string;
	title?: string;
	isRemote: boolean;
	attachmentFilename?: string;
}

export interface ConversionContext {
	attachmentsBase: string;
	imageMode: 'upload' | 'external';
	downloadRemoteImages: boolean;
	/** Macro name emitted for mermaid code fences (matches the installed Confluence app). */
	mermaidMacro: string;
	images: ImageReference[];
}

export interface ConversionResult {
	storage: string;
	images: ImageReference[];
}

export interface ConfluencePage {
	id: string;
	title: string;
	version: {
		number: number;
		message?: string;
	};
	body?: {
		storage?: {
			value: string;
			representation: string;
		};
	};
	_links?: {
		webui?: string;
		base?: string;
	};
}

export interface ConfluencePageUpdate {
	id: string;
	status: 'current';
	title: string;
	body: {
		representation: 'storage';
		value: string;
	};
	version: {
		number: number;
		message?: string;
	};
}

export interface ConfluenceAttachment {
	id: string;
	title: string;
	mediaType: string;
	fileSize: number;
	_links?: {
		download?: string;
	};
}

export interface ActionOutputs {
	pageUrl: string;
	pageId: string;
	version: number;
	updated: boolean;
	created: boolean;
	attachmentsUploaded: number;
	contentHash: string;
	/** Page title (resolved or current). Not set in dry run. */
	title?: string;
	/** Number of images referenced by the Markdown. */
	imagesCount?: number;
	/** Set only in preview mode: what a publish would do. */
	preview?: PreviewInfo;
}

/** What a publish would do to one page, as determined by a read-only preview. */
export type PreviewStatus = 'create' | 'update' | 'unchanged';

export interface PreviewInfo {
	status: PreviewStatus;
	/** The title differs from the current page title (update only). */
	titleChanged: boolean;
	/** Current page title before the publish (update only). */
	currentTitle?: string;
	/**
	 * The latest version of the page was not written by confluence-md, so a
	 * publish would overwrite edits made in Confluence (update only).
	 */
	editedInConfluence: boolean;
}

export interface ConfluencePageCreate {
	spaceId: string;
	status: 'current';
	title: string;
	parentId?: string;
	body: { representation: 'storage'; value: string };
}

export interface ConfluenceSpaceResult {
	results: Array<{ id: string; key: string; name: string }>;
}

export type PageTarget =
	| { mode: 'update'; pageId: string }
	| { mode: 'create'; spaceKey: string; parentPageId?: string };

export interface ResolvedSourceFile {
	path: string;
	displayPath: string;
}

export interface MultiRunItemResult {
	source: string;
	pageUrl: string;
	pageId: string;
	version: number;
	updated: boolean;
	attachmentsUploaded: number;
	contentHash: string;
	created?: boolean;
	title?: string;
	imagesCount?: number;
	preview?: PreviewInfo;
}

export interface MultiRunFailure {
	source: string;
	error: string;
}

export interface MultiRunSkipped {
	source: string;
	reason: string;
}

export interface MultiRunSummary {
	total: number;
	succeeded: number;
	failed: number;
	skipped: number;
	updated: number;
	attachmentsUploaded: number;
}

export interface MultiRunResult {
	summary: MultiRunSummary;
	results: MultiRunItemResult[];
	failures: MultiRunFailure[];
	skipped: MultiRunSkipped[];
}
