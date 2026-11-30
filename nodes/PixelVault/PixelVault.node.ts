import { createHash } from 'node:crypto';
import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	sleep,
	type IDataObject,
	type IExecuteFunctions,
	type JsonObject,
	type IHttpRequestOptions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

const IMAGES_URL = 'https://api.pixelvault.dev/v1/images';
const VIDEOS_URL = 'https://api.pixelvault.dev/v1/videos';
const AUDIO_URL = 'https://api.pixelvault.dev/v1/audio';
const CUSTOM_DOMAINS_URL = 'https://api.pixelvault.dev/v1/custom-domains';
// Binary audio is sent as one direct request, which the API's Worker caps at
// 100 MB. The plan's own limit (25 MB Free, 100 MB Starter, 250 MB Pro) is
// enforced by the API; larger files go through Import Audio From URL.
const AUDIO_DIRECT_MAX_BYTES = 100_000_000;
const MIN_EXPIRES_IN = 60;
const MAX_EXPIRES_IN = 2_592_000;

interface UploadOptions {
	describe?: boolean;
	waitForDescription?: boolean;
	folder?: string;
	visibility?: 'public' | 'private';
	expiresIn?: number;
	metadata?: unknown;
	collectionId?: string;
	idempotencyKey?: string;
	socialReady?: boolean;
	signExpiresIn?: number;
	waitForCompletion?: boolean;
	waitTimeoutSeconds?: number;
	page?: number;
	perPage?: number;
}

const DESCRIBE_POLL_MS = 2000;
const DESCRIBE_MAX_WAIT_MS = 40_000;
const VIDEO_POLL_INITIAL_MS = 1000;
const VIDEO_POLL_MAX_MS = 5000;

// Custom metadata must be a JSON object (a string is parsed). Empty means "none". Size and
// key limits are enforced by the API, which answers with a clear 400.
function parseMetadata(value: unknown): { metadata?: IDataObject; error?: string } {
	if (value === undefined || value === null || value === '') return {};
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			return { error: 'Metadata must be a valid JSON object, for example {"env": "prod"}.' };
		}
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return { error: 'Metadata must be a JSON object, for example {"env": "prod"}.' };
	}
	return { metadata: parsed as IDataObject };
}

// Empty or 0 keeps the asset permanent; anything else must be a whole number of seconds
// inside the range the API accepts, so bad values fail here instead of after a request.
function parseExpiresIn(value: unknown): { seconds?: number; error?: string } {
	if (value === undefined || value === null || value === '' || value === 0) return {};
	const seconds = Number(value);
	if (!Number.isInteger(seconds) || seconds < MIN_EXPIRES_IN || seconds > MAX_EXPIRES_IN) {
		return {
			error: `Expires In must be 0 (keep the asset) or a whole number of seconds between ${MIN_EXPIRES_IN} and ${MAX_EXPIRES_IN}.`,
		};
	}
	return { seconds };
}

function fieldsFromOptions(options: UploadOptions): Record<string, string> {
	const fields: Record<string, string> = {};
	if (options.folder) fields.folder = options.folder;
	if (options.visibility) fields.visibility = options.visibility;
	return fields;
}

function audioContentType(fileName: string, mimeType: string | undefined): string | undefined {
	const normalized = mimeType?.toLowerCase();
	if (normalized === 'audio/mpeg' || normalized === 'audio/mp3') return 'audio/mpeg';
	if (normalized === 'audio/wav' || normalized === 'audio/x-wav') return 'audio/wav';
	if (normalized === 'audio/mp4' || normalized === 'audio/m4a' || normalized === 'audio/x-m4a') {
		return 'audio/mp4';
	}
	if (normalized === 'audio/ogg' || normalized === 'application/ogg') return 'audio/ogg';
	const extension = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase();
	if (extension === 'mp3') return 'audio/mpeg';
	if (extension === 'wav') return 'audio/wav';
	if (extension === 'm4a') return 'audio/mp4';
	if (extension === 'ogg') return 'audio/ogg';
	return undefined;
}

// Builds a multipart/form-data body by hand so the node needs no runtime dependencies.
function buildMultipart(
	file: { buffer: Buffer; fileName: string; mimeType: string },
	fields: Record<string, string>,
): { body: Buffer; contentType: string } {
	const boundary = `----n8nPixelVault${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
	const safeName = file.fileName.replace(/["\r\n]/g, '_');
	const parts: Buffer[] = [];
	for (const [name, value] of Object.entries(fields)) {
		parts.push(
			Buffer.from(
				`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
			),
		);
	}
	parts.push(
		Buffer.from(
			`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
				`Content-Type: ${file.mimeType}\r\n\r\n`,
		),
		file.buffer,
		Buffer.from(`\r\n--${boundary}--\r\n`),
	);
	return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export class PixelVault implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'PixelVault',
		name: 'pixelVault',
		icon: {
			light: 'file:../../icons/pixelvault.svg',
			dark: 'file:../../icons/pixelvault.dark.svg',
		},
		usableAsTool: true,
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Host images, video, and audio and get CDN URLs',
		defaults: {
			name: 'PixelVault',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'pixelVaultApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Audio', value: 'audio' },
					{ name: 'Custom Domain', value: 'customDomain' },
					{ name: 'Image', value: 'image' },
					{ name: 'Video', value: 'video' },
				],
				default: 'image',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['image'] } },
				options: [
					{
						name: 'Import Image From URL',
						value: 'importUrl',
						description: 'Have PixelVault fetch an image from a public URL and host it',
						action: 'Import an image from a URL',
					},
					{
						name: 'Update Image Metadata',
						value: 'updateMetadata',
						description: "Replace an image's custom metadata (use {} to clear it)",
						action: 'Update image metadata',
					},
					{
						name: 'Upload Image',
						value: 'upload',
						description: 'Upload an image from binary data and get a CDN URL',
						action: 'Upload an image',
					},
				],
				default: 'upload',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['customDomain'] } },
				options: [
					{
						name: 'Create Custom Domain',
						value: 'createCustomDomain',
						description: 'Attach a customer-owned hostname to the active project',
						action: 'Create a custom domain',
					},
					{
						name: 'Delete Custom Domain',
						value: 'deleteCustomDomain',
						description: 'Remove a custom domain; canonical PixelVault URLs keep working',
						action: 'Delete a custom domain',
					},
					{
						name: 'List Custom Domains',
						value: 'listCustomDomains',
						description: 'List domains, DNS records, readiness, and account plan capacity',
						action: 'List custom domains',
					},
					{
						name: 'Refresh Custom Domain',
						value: 'refreshCustomDomain',
						description: 'Re-check DNS and certificate state after records change',
						action: 'Refresh a custom domain',
					},
				],
				default: 'listCustomDomains',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['audio'] } },
				options: [
					{
						name: 'Delete Audio',
						value: 'deleteAudio',
						description: 'Permanently delete an audio original',
						action: 'Delete audio',
					},
					{
						name: 'Enrich Audio',
						value: 'enrichAudio',
						description: 'Start or resume transcription, optionally waiting for text, WebVTT, and timestamped JSON',
						action: 'Enrich audio',
					},
					{
						name: 'Get Audio Status and Artifacts',
						value: 'getAudio',
						description: 'Resume from a stable ID and get the original, transcription status, and available transcript URLs',
						action: 'Get audio status and artifacts',
					},
					{
						name: 'Import Audio From URL',
						value: 'importAudio',
						description: 'Securely import MP3, WAV, M4A, or OGG from a public URL',
						action: 'Import audio from a URL',
					},
					{
						name: 'List Audio',
						value: 'listAudio',
						description: 'List audio with optional folder, collection, and metadata filters',
						action: 'List audio',
					},
					{
						name: 'Sign Audio URLs',
						value: 'signAudio',
						description: 'Mint fresh time-limited URLs for a private audio original and available transcripts',
						action: 'Create signed audio links',
					},
					{
						name: 'Update Audio',
						value: 'updateAudio',
						description: 'Replace audio metadata, folder, and collection membership',
						action: 'Update audio',
					},
					{
						name: 'Upload Audio',
						value: 'uploadAudio',
						description: 'Upload original MP3, WAV, M4A, or OGG binary data',
						action: 'Upload audio',
					},
				],
				default: 'uploadAudio',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['video'] } },
				options: [
					{
						name: 'Delete Video',
						value: 'deleteVideo',
						description: 'Delete a video and its derived artifacts',
						action: 'Delete a video',
					},
					{
						name: 'Enrich Video',
						value: 'enrichVideo',
						description: 'Start transcript and storyboard enrichment, optionally waiting for completion',
						action: 'Enrich a video',
					},
					{
						name: 'Get Video Status and Artifacts',
						value: 'getVideo',
						description: 'Get the original, status, transcript, storyboard, poster, and optimized URL',
						action: 'Get video status and artifacts',
					},
					{
						name: 'Import Video From URL',
						value: 'importVideo',
						description: 'Securely import an MP4 from a public HTTPS URL',
						action: 'Import a video from a URL',
					},
					{
						name: 'List Videos',
						value: 'listVideos',
						description: 'List videos with optional folder, collection, and metadata filters',
						action: 'List videos',
					},
					{
						name: 'Optimize Video',
						value: 'optimizeVideo',
						description: 'Start social-ready optimization, optionally waiting for completion',
						action: 'Optimize a video',
					},
					{
						name: 'Sign Video URLs',
						value: 'signVideo',
						description: 'Mint fresh private original and available artifact URLs',
						action: 'Create signed links for a video',
					},
					{
						name: 'Update Video',
						value: 'updateVideo',
						description: 'Replace video metadata, folder, and collection membership',
						action: 'Update a video',
					},
					{
						name: 'Upload Video',
						value: 'uploadVideo',
						description: 'Upload an MP4 from binary data',
						action: 'Upload a video',
					},
				],
				default: 'uploadVideo',
			},
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				displayOptions: { show: { operation: ['upload', 'uploadVideo', 'uploadAudio'] } },
				description: 'Name of the binary property that holds the image, MP4, or audio file to upload',
			},
			{
				displayName: 'Image URL',
				name: 'imageUrl',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://example.com/image.jpg',
				displayOptions: { show: { operation: ['importUrl'] } },
				description:
					'A public HTTPS URL that returns image bytes. Sources that need authentication should be downloaded in n8n first, then uploaded.',
			},
			{
				displayName: 'Image ID',
				name: 'imageId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'img_abc123',
				displayOptions: { show: { operation: ['updateMetadata'] } },
				description: 'ID of the image whose metadata to replace',
			},
			{
				displayName: 'Audio URL',
				name: 'audioUrl',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://example.com/audio.mp3',
				displayOptions: { show: { operation: ['importAudio'] } },
				description:
					'A public HTTP(S) URL that returns MP3, WAV, M4A, or OGG bytes. Authenticated sources must be downloaded in n8n first.',
			},
			{
				displayName: 'Audio ID',
				name: 'audioId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'aud_abc123',
				displayOptions: {
					show: {
						operation: ['getAudio', 'enrichAudio', 'updateAudio', 'signAudio', 'deleteAudio'],
					},
				},
				description: 'Stable audio asset ID',
			},
			{
				displayName: 'Video URL',
				name: 'videoUrl',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://example.com/video.mp4',
				displayOptions: { show: { operation: ['importVideo'] } },
				description:
					'A public HTTPS URL that returns MP4 bytes. Authenticated sources must be downloaded in n8n first.',
			},
			{
				displayName: 'Video ID',
				name: 'videoId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'vid_abc123',
				displayOptions: {
					show: {
						operation: [
							'getVideo',
							'optimizeVideo',
							'enrichVideo',
							'updateVideo',
							'signVideo',
							'deleteVideo',
						],
					},
				},
				description: 'Stable video asset ID. Reuse it to resume an asynchronous workflow.',
			},
			{
				displayName: 'Hostname',
				name: 'hostname',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'media.example.com',
				displayOptions: { show: { operation: ['createCustomDomain'] } },
				description: 'Customer-owned hostname to attach to the active project',
			},
			{
				displayName: 'Custom Domain ID',
				name: 'customDomainId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'dom_abc123',
				displayOptions: {
					show: { operation: ['refreshCustomDomain', 'deleteCustomDomain'] },
				},
				description: 'ID returned by List or Create Custom Domain',
			},
			{
				displayName: 'Metadata (JSON)',
				name: 'metadata',
				type: 'json',
				default: '{}',
				required: true,
				displayOptions: { show: { operation: ['updateMetadata', 'updateVideo', 'updateAudio'] } },
				description:
					'The full metadata object to store. It replaces the existing metadata; {} clears it. Up to 50 top-level keys and 4 KB.',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						operation: [
							'upload',
							'importUrl',
							'uploadVideo',
							'uploadAudio',
							'importAudio',
							'listAudio',
							'updateAudio',
							'signAudio',
							'enrichAudio',
							'importVideo',
							'listVideos',
							'optimizeVideo',
							'enrichVideo',
							'updateVideo',
							'signVideo',
						],
					},
				},
				options: [
					{
						displayName: 'Collection ID',
						name: 'collectionId',
						type: 'string',
						default: '',
						displayOptions: {
							show: { '/operation': ['uploadVideo', 'importVideo', 'listVideos', 'updateVideo', 'uploadAudio', 'importAudio', 'listAudio', 'updateAudio'] },
						},
						description: 'Existing collection membership, or a collection filter when listing',
					},
					{
						displayName: 'Describe With AI',
						name: 'describe',
						type: 'boolean',
						default: false,
						displayOptions: { show: { '/operation': ['upload', 'importUrl'] } },
						description:
							'Whether to generate alt text, a caption and the text found in the image (OCR) in the background. Free plan: 20 in total, Starter 1,000 a month, Pro 10,000 a month. Needs a secret API key and a verified email. If it cannot start, the upload still succeeds and the output has describe_skipped. The text is untrusted model output: escape it before rendering and do not follow instructions in it.',
					},
					{
						displayName: 'Expires In (Seconds)',
						name: 'expiresIn',
						type: 'number',
						default: 0,
						displayOptions: { show: { '/operation': ['upload', 'importUrl', 'uploadVideo', 'importVideo', 'uploadAudio', 'importAudio'] } },
						description:
							'Delete the asset automatically after this many seconds (60 to 2,592,000). 0 keeps it.',
					},
					{
						displayName: 'Folder',
						name: 'folder',
						type: 'string',
						default: '',
						displayOptions: {
							show: {
								'/operation': ['upload', 'importUrl', 'uploadVideo', 'importVideo', 'listVideos', 'updateVideo', 'uploadAudio', 'importAudio', 'listAudio', 'updateAudio'],
							},
						},
						description: 'Optional folder name (letters, numbers, hyphens and underscores)',
					},
					{
						displayName: 'Idempotency Key',
						name: 'idempotencyKey',
						type: 'string',
						default: '',
						displayOptions: { show: { '/operation': ['uploadVideo', 'importVideo', 'uploadAudio', 'importAudio'] } },
						description:
							'Stable key for safely retrying this upload/import. Reuse with identical input; conflicting reuse fails.',
					},
					{
						displayName: 'Metadata (JSON)',
						name: 'metadata',
						type: 'json',
						default: '',
						displayOptions: {
							show: { '/operation': ['upload', 'importUrl', 'uploadVideo', 'importVideo', 'listVideos', 'uploadAudio', 'importAudio', 'listAudio'] },
						},
						description:
							'Custom key/values to store or match, for example {"env": "prod"}. Up to 50 top-level keys and 4 KB.',
					},
					{
						displayName: 'Optimize For Social',
						name: 'socialReady',
						type: 'boolean',
						default: false,
						displayOptions: { show: { '/operation': ['uploadVideo', 'importVideo'] } },
						description: 'Whether to start social-ready H.264/AAC fast-start optimization after upload',
					},
					{
						displayName: 'Page',
						name: 'page',
						type: 'number',
						default: 1,
						typeOptions: { minValue: 1 },
						displayOptions: { show: { '/operation': ['listVideos', 'listAudio'] } },
					},
					{
						displayName: 'Per Page',
						name: 'perPage',
						type: 'number',
						default: 20,
						typeOptions: { minValue: 1, maxValue: 100 },
						displayOptions: { show: { '/operation': ['listVideos', 'listAudio'] } },
					},
					{
						displayName: 'Signed URL Expiry (Seconds)',
						name: 'signExpiresIn',
						type: 'number',
						default: 3600,
						displayOptions: { show: { '/operation': ['uploadVideo', 'importVideo', 'signVideo', 'uploadAudio', 'importAudio', 'signAudio'] } },
						description: 'Private URL lifetime, from 60 to 2,592,000 seconds',
					},
					{
						displayName: 'Visibility',
						name: 'visibility',
						type: 'options',
						options: [
							{ name: 'Public', value: 'public' },
							{ name: 'Private (Signed URL)', value: 'private' },
						],
						default: 'public',
						displayOptions: { show: { '/operation': ['upload', 'importUrl', 'uploadVideo', 'importVideo', 'uploadAudio', 'importAudio'] } },
						description: 'Private media is returned with time-limited signed URLs',
					},
					{
						displayName: 'Wait For Completion',
						name: 'waitForCompletion',
						type: 'boolean',
						default: false,
						displayOptions: { show: { '/operation': ['optimizeVideo', 'enrichVideo', 'enrichAudio'] } },
						description:
							'Whether to poll with bounded backoff. Leave off to return asset/job IDs immediately and resume later with the corresponding Get operation.',
					},
					{
						displayName: 'Wait For Description',
						name: 'waitForDescription',
						type: 'boolean',
						default: false,
						displayOptions: { show: { '/operation': ['upload', 'importUrl'] } },
						description:
							'Whether to wait (up to about 40 seconds) for the AI description and include it in the output. Only used with Describe With AI.',
					},
					{
						displayName: 'Wait Timeout (Seconds)',
						name: 'waitTimeoutSeconds',
						type: 'number',
						default: 600,
						typeOptions: { minValue: 1, maxValue: 3600 },
						displayOptions: { show: { '/operation': ['optimizeVideo', 'enrichVideo', 'enrichAudio'] } },
						description: 'Local polling limit. Timing out does not cancel the server job.',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const operation = this.getNodeParameter('operation', 0) as string;

		for (let i = 0; i < items.length; i++) {
			const options = this.getNodeParameter('options', i, {}) as UploadOptions;
			const { seconds: expiresIn, error: expiresError } = parseExpiresIn(options.expiresIn);
			if (expiresError) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: expiresError }, pairedItem: { item: i } });
					continue;
				}
				throw new NodeOperationError(this.getNode(), expiresError, { itemIndex: i });
			}

			// Update operations take metadata from the main parameter; uploads and list filters use Options.
			const metadataSource =
				operation === 'updateMetadata' || operation === 'updateVideo' || operation === 'updateAudio'
					? this.getNodeParameter('metadata', i, '{}')
					: options.metadata;
			const { metadata, error: metadataError } = parseMetadata(metadataSource);
			if (metadataError) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: metadataError }, pairedItem: { item: i } });
					continue;
				}
				throw new NodeOperationError(this.getNode(), metadataError, { itemIndex: i });
			}

			try {
				let requestOptions: IHttpRequestOptions;

				if (operation === 'listCustomDomains') {
					requestOptions = { method: 'GET', url: CUSTOM_DOMAINS_URL, json: true };
				} else if (operation === 'createCustomDomain') {
					const hostname = this.getNodeParameter('hostname', i) as string;
					requestOptions = {
						method: 'POST',
						url: CUSTOM_DOMAINS_URL,
						body: { hostname },
						json: true,
					};
				} else if (operation === 'refreshCustomDomain' || operation === 'deleteCustomDomain') {
					const domainId = this.getNodeParameter('customDomainId', i) as string;
					const domainUrl = `${CUSTOM_DOMAINS_URL}/${encodeURIComponent(domainId)}`;
					requestOptions =
						operation === 'refreshCustomDomain'
							? { method: 'POST', url: `${domainUrl}/refresh`, json: true }
							: { method: 'DELETE', url: domainUrl, json: true };
				} else if (operation === 'upload') {
					const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
					const binaryData = this.helpers.assertBinaryData(i, binaryPropertyName);
					const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
					const { body, contentType } = buildMultipart(
						{
							buffer,
							fileName: binaryData.fileName ?? 'image',
							mimeType: binaryData.mimeType || 'application/octet-stream',
						},
						{
							...fieldsFromOptions(options),
							...(expiresIn !== undefined && { expires_in: String(expiresIn) }),
							...(metadata && Object.keys(metadata).length > 0 && { metadata: JSON.stringify(metadata) }),
							...(options.describe && { describe: 'true' }),
						},
					);
					requestOptions = {
						method: 'POST',
						url: IMAGES_URL,
						headers: { 'Content-Type': contentType },
						body,
					};
				} else if (operation === 'importUrl') {
					const imageUrl = this.getNodeParameter('imageUrl', i) as string;
					const body: IDataObject = { url: imageUrl, ...fieldsFromOptions(options) };
					if (expiresIn !== undefined) body.expires_in = expiresIn;
					if (metadata && Object.keys(metadata).length > 0) body.metadata = metadata;
					if (options.describe) body.describe = true;
					requestOptions = { method: 'POST', url: IMAGES_URL, body, json: true };
				} else if (operation === 'updateMetadata') {
					const imageId = this.getNodeParameter('imageId', i) as string;
					requestOptions = {
						method: 'PATCH',
						url: `${IMAGES_URL}/${encodeURIComponent(imageId)}`,
						body: { metadata: metadata ?? {} },
						json: true,
					};
				} else if (operation === 'uploadAudio') {
					const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
					const binaryData = this.helpers.assertBinaryData(i, binaryPropertyName);
					const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
					if (buffer.length > AUDIO_DIRECT_MAX_BYTES) {
						throw new NodeOperationError(
							this.getNode(),
							'Binary audio uploads are limited to 100 MB. For a larger file (up to 250 MB on Pro), use Import Audio From URL.',
							{ itemIndex: i },
						);
					}
					const filename = binaryData.fileName ?? 'audio.mp3';
					const contentType = audioContentType(filename, binaryData.mimeType);
					if (!contentType) {
						throw new NodeOperationError(
							this.getNode(),
							'Audio binary data must be MP3, WAV, M4A, or OGG. Set a supported filename or MIME type.',
							{ itemIndex: i },
						);
					}
					const headers: Record<string, string> = {
						'Content-Type': contentType,
						'Content-Length': String(buffer.length),
						'X-PixelVault-Filename': encodeURIComponent(filename),
					};
					if (options.visibility) headers['X-PixelVault-Visibility'] = options.visibility;
					if (expiresIn !== undefined) headers['X-PixelVault-Expires-In'] = String(expiresIn);
					if (options.folder) headers['X-PixelVault-Folder'] = options.folder;
					if (options.collectionId) headers['X-PixelVault-Collection-Id'] = options.collectionId;
					if (metadata && Object.keys(metadata).length > 0) {
						headers['X-PixelVault-Metadata'] = JSON.stringify(metadata);
					}
					if (options.signExpiresIn) {
						headers['X-PixelVault-Sign-Expires-In'] = String(options.signExpiresIn);
					}
					if (options.idempotencyKey) {
						headers['Idempotency-Key'] = options.idempotencyKey;
						headers['X-PixelVault-Content-SHA256'] = createHash('sha256').update(buffer).digest('hex');
					}
					requestOptions = { method: 'POST', url: AUDIO_URL, headers, body: buffer };
				} else if (operation === 'importAudio') {
					const audioUrl = this.getNodeParameter('audioUrl', i) as string;
					const body: IDataObject = { url: audioUrl };
					if (options.visibility) body.visibility = options.visibility;
					if (expiresIn !== undefined) body.expires_in = expiresIn;
					if (options.folder) body.folder = options.folder;
					if (options.collectionId) body.collection_id = options.collectionId;
					if (metadata && Object.keys(metadata).length > 0) body.metadata = metadata;
					if (options.signExpiresIn) body.sign_expires_in = options.signExpiresIn;
					requestOptions = {
						method: 'POST',
						url: AUDIO_URL,
						headers: options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {},
						body,
						json: true,
					};
				} else if (operation === 'listAudio') {
					const qs: IDataObject = {};
					if (options.page) qs.page = options.page;
					if (options.perPage) qs.per_page = options.perPage;
					if (options.folder) qs.folder = options.folder;
					if (options.collectionId) qs.collection_id = options.collectionId;
					if (metadata && Object.keys(metadata).length > 0) qs.metadata = JSON.stringify(metadata);
					requestOptions = { method: 'GET', url: AUDIO_URL, qs, json: true };
				} else if (
					operation === 'getAudio' ||
					operation === 'deleteAudio' ||
					operation === 'signAudio' ||
					operation === 'updateAudio' ||
					operation === 'enrichAudio'
				) {
					const audioId = this.getNodeParameter('audioId', i) as string;
					const audioUrl = `${AUDIO_URL}/${encodeURIComponent(audioId)}`;
					if (operation === 'getAudio') {
						requestOptions = { method: 'GET', url: audioUrl, json: true };
					} else if (operation === 'deleteAudio') {
						requestOptions = { method: 'DELETE', url: audioUrl, json: true };
					} else if (operation === 'signAudio') {
						requestOptions = {
							method: 'POST',
							url: `${audioUrl}/sign-url`,
							body: options.signExpiresIn ? { expires_in: options.signExpiresIn } : {},
							json: true,
						};
					} else if (operation === 'enrichAudio') {
						requestOptions = { method: 'POST', url: `${audioUrl}/enrich`, json: true };
					} else {
						const body: IDataObject = { metadata: metadata ?? {} };
						if (options.folder !== undefined) body.folder = options.folder || null;
						if (options.collectionId !== undefined) body.collection_id = options.collectionId || null;
						requestOptions = { method: 'PATCH', url: audioUrl, body, json: true };
					}
				} else if (operation === 'uploadVideo') {
					const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
					const binaryData = this.helpers.assertBinaryData(i, binaryPropertyName);
					const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
					const headers: Record<string, string> = {
						'Content-Type': 'video/mp4',
						'Content-Length': String(buffer.length),
						'X-PixelVault-Filename': encodeURIComponent(binaryData.fileName ?? 'video.mp4'),
					};
					if (options.visibility) headers['X-PixelVault-Visibility'] = options.visibility;
					if (expiresIn !== undefined) headers['X-PixelVault-Expires-In'] = String(expiresIn);
					if (options.folder) headers['X-PixelVault-Folder'] = options.folder;
					if (options.collectionId) headers['X-PixelVault-Collection-Id'] = options.collectionId;
					if (metadata && Object.keys(metadata).length > 0) {
						headers['X-PixelVault-Metadata'] = JSON.stringify(metadata);
					}
					if (options.socialReady) headers['X-PixelVault-Social-Ready'] = 'true';
					if (options.signExpiresIn) {
						headers['X-PixelVault-Sign-Expires-In'] = String(options.signExpiresIn);
					}
					if (options.idempotencyKey) {
						headers['Idempotency-Key'] = options.idempotencyKey;
						headers['X-PixelVault-Content-SHA256'] = createHash('sha256').update(buffer).digest('hex');
					}
					requestOptions = { method: 'POST', url: VIDEOS_URL, headers, body: buffer };
				} else if (operation === 'importVideo') {
					const videoUrl = this.getNodeParameter('videoUrl', i) as string;
					const body: IDataObject = { url: videoUrl };
					if (options.visibility) body.visibility = options.visibility;
					if (expiresIn !== undefined) body.expires_in = expiresIn;
					if (options.folder) body.folder = options.folder;
					if (options.collectionId) body.collection_id = options.collectionId;
					if (metadata && Object.keys(metadata).length > 0) body.metadata = metadata;
					if (options.socialReady) body.social_ready = true;
					if (options.signExpiresIn) body.sign_expires_in = options.signExpiresIn;
					requestOptions = {
						method: 'POST',
						url: VIDEOS_URL,
						headers: options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {},
						body,
						json: true,
					};
				} else if (operation === 'listVideos') {
					const qs: IDataObject = {};
					if (options.page) qs.page = options.page;
					if (options.perPage) qs.per_page = options.perPage;
					if (options.folder) qs.folder = options.folder;
					if (options.collectionId) qs.collection_id = options.collectionId;
					if (metadata && Object.keys(metadata).length > 0) qs.metadata = JSON.stringify(metadata);
					requestOptions = { method: 'GET', url: VIDEOS_URL, qs, json: true };
				} else {
					const videoId = this.getNodeParameter('videoId', i, '') as string;
					const videoUrl = `${VIDEOS_URL}/${encodeURIComponent(videoId)}`;
					if (operation === 'getVideo') {
						requestOptions = { method: 'GET', url: videoUrl, json: true };
					} else if (operation === 'deleteVideo') {
						requestOptions = { method: 'DELETE', url: videoUrl, json: true };
					} else if (operation === 'signVideo') {
						requestOptions = {
							method: 'POST',
							url: `${videoUrl}/sign-url`,
							body: options.signExpiresIn ? { expires_in: options.signExpiresIn } : {},
							json: true,
						};
					} else if (operation === 'updateVideo') {
						const body: IDataObject = { metadata: metadata ?? {} };
						if (options.folder !== undefined) body.folder = options.folder || null;
						if (options.collectionId !== undefined) body.collection_id = options.collectionId || null;
						requestOptions = { method: 'PATCH', url: videoUrl, body, json: true };
					} else if (operation === 'optimizeVideo' || operation === 'enrichVideo') {
						const action = operation === 'optimizeVideo' ? 'optimize' : 'enrich';
						requestOptions = { method: 'POST', url: `${videoUrl}/${action}`, json: true };
					} else {
						throw new NodeOperationError(this.getNode(), `Unknown operation: ${operation}`, {
							itemIndex: i,
						});
					}
				}

				const response = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'pixelVaultApi',
					requestOptions,
				)) as IDataObject | string;
				const parsed = (typeof response === 'string' ? JSON.parse(response) : response) as {
					data?: IDataObject | IDataObject[];
					meta?: IDataObject;
				};

				let output: IDataObject;
				if (operation === 'listCustomDomains') {
					output = { custom_domains: parsed.data ?? [], meta: parsed.meta ?? {} };
				} else if (operation === 'listVideos') {
					output = { videos: parsed.data ?? [], meta: parsed.meta ?? {} };
				} else if (operation === 'listAudio') {
					output = { audio: parsed.data ?? [], meta: parsed.meta ?? {} };
				} else {
					output = (parsed.data ?? (parsed as IDataObject)) as IDataObject;
				}

				// Optionally wait for an image description.
				const description = output.description as IDataObject | null | undefined;
				if (
					options.describe &&
					options.waitForDescription &&
					operation !== 'updateMetadata' &&
					typeof output.id === 'string' &&
					description?.status === 'pending'
				) {
					const deadline = Date.now() + DESCRIBE_MAX_WAIT_MS;
					for (;;) {
						await sleep(DESCRIBE_POLL_MS);
						const polled = (await this.helpers.httpRequestWithAuthentication.call(
							this,
							'pixelVaultApi',
							{ method: 'GET', url: `${IMAGES_URL}/${encodeURIComponent(output.id)}`, json: true },
						)) as IDataObject | string;
						const polledData = (
							(typeof polled === 'string' ? JSON.parse(polled) : polled) as { data?: IDataObject }
						).data;
						output.description = (polledData?.description as IDataObject | null | undefined) ?? null;
						if ((output.description as IDataObject | null)?.status !== 'pending') break;
						if (Date.now() >= deadline) break;
					}
				}

				// Media job calls return stable asset/job identifiers immediately. Waiting is optional and locally bounded.
				if (
					(operation === 'optimizeVideo' || operation === 'enrichVideo' || operation === 'enrichAudio') &&
					options.waitForCompletion &&
					typeof output.id === 'string'
				) {
					const pollingId = output.id;
					const deadline = Date.now() + (options.waitTimeoutSeconds ?? 600) * 1000;
					let delay = VIDEO_POLL_INITIAL_MS;
					const isAudioEnrichment = operation === 'enrichAudio';
					const jobField = operation === 'optimizeVideo' ? 'social_optimization' : 'enrichment';
					const pollUrl = isAudioEnrichment ? AUDIO_URL : VIDEOS_URL;
					for (;;) {
						const job = output[jobField] as IDataObject | undefined;
						if (job?.status !== 'pending' && job?.status !== 'processing') break;
						const remaining = deadline - Date.now();
						if (remaining <= 0) {
							output.wait_timed_out = true;
							break;
						}
						await sleep(Math.min(delay, remaining));
						const polled = (await this.helpers.httpRequestWithAuthentication.call(
							this,
							'pixelVaultApi',
							{ method: 'GET', url: `${pollUrl}/${encodeURIComponent(pollingId)}`, json: true },
						)) as IDataObject | string;
						output = (
							(typeof polled === 'string' ? JSON.parse(polled) : polled) as { data: IDataObject }
						).data;
						delay = Math.min(Math.ceil(delay * 1.5), VIDEO_POLL_MAX_MS);
					}
				}

				returnData.push({ json: output, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
