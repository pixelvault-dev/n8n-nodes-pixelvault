// Builds demo/pixelvault-review-workflow.json: one n8n workflow that runs every image, video and
// audio operation of the PixelVault node once, for the n8n Creator Portal review recording.
// Sample files are the ones in demo/assets, fetched from this repository's main branch.
//
//   node demo/build-review-workflow.mjs

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const NODE_TYPE = 'n8n-nodes-pixelvault.pixelVault';
const CREDENTIAL = { pixelVaultApi: { id: 'pixelvault-review', name: 'PixelVault account' } };
const SAMPLES =
	'https://raw.githubusercontent.com/pixelvault-dev/n8n-nodes-pixelvault/main/demo/assets';
const SAMPLE_IMAGE = `${SAMPLES}/pixelvault-demo.png`;
const SAMPLE_VIDEO = `${SAMPLES}/pixelvault-demo.mp4`;
const SAMPLE_AUDIO = `${SAMPLES}/pixelvault-demo.m4a`;
const TRIGGER = 'When clicking ‘Execute workflow’';
const FOLDER = 'n8n-review';
const TAG = '{"source":"n8n-review"}';
const TAG_REVIEWED = '{"source":"n8n-review","reviewed":true}';
const STEP = 260;

const id = (name) => {
	const h = createHash('sha256').update(name).digest('hex');
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

const nodes = [];
const connections = {};

const connect = (from, to) => {
	connections[from] ??= { main: [[]] };
	connections[from].main[0].push({ node: to, type: 'main', index: 0 });
};

const add = (node) => {
	nodes.push({ id: id(node.name), typeVersion: 1, ...node });
	return node.name;
};

// Each row downloads one sample file, then runs a linear chain of PixelVault nodes on it.
const row = (y, sampleUrl, steps) => {
	const download = add({
		name: `Download ${sampleUrl.split('.').pop().toUpperCase()} sample`,
		type: 'n8n-nodes-base.httpRequest',
		typeVersion: 4.2,
		position: [240, y],
		parameters: {
			url: sampleUrl,
			options: { response: { response: { responseFormat: 'file' } } },
		},
	});
	connect(TRIGGER, download);
	let previous = download;
	steps.forEach(([name, parameters], index) => {
		add({
			name,
			type: NODE_TYPE,
			position: [500 + index * STEP, y],
			parameters,
			credentials: CREDENTIAL,
		});
		connect(previous, name);
		previous = name;
	});
};

add({
	name: 'Review notes',
	type: 'n8n-nodes-base.stickyNote',
	position: [-40, -300],
	parameters: {
		width: 760,
		height: 240,
		content: [
			'## PixelVault node: every operation, once',
			'1. Create a **PixelVault API** credential named `PixelVault account` (secret key from pixelvault.dev/dashboard).',
			'2. Click **Execute workflow**. Each row downloads a sample file from the node repository, uploads it, imports the same file again by URL as a private asset, then reads, lists, updates, signs, processes and deletes it.',
			'',
			'Clean-up: uploaded video and audio are deleted at the end of their row; imports and images expire on their own (1 hour / 1 day). Custom Domain operations are not included: they need a hostname with DNS you control.',
		].join('\n'),
	},
});

add({ name: TRIGGER, type: 'n8n-nodes-base.manualTrigger', position: [0, 300], parameters: {} });

row(0, SAMPLE_IMAGE, [
	[
		'Upload Image',
		{
			resource: 'image',
			operation: 'upload',
			binaryPropertyName: 'data',
			options: {
				folder: FOLDER,
				metadata: TAG,
				expiresIn: 86400,
				describe: true,
				waitForDescription: true,
			},
		},
	],
	[
		'Import Image From URL',
		{
			resource: 'image',
			operation: 'importUrl',
			imageUrl: SAMPLE_IMAGE,
			options: { folder: FOLDER, expiresIn: 86400, visibility: 'private' },
		},
	],
	[
		'Update Image Metadata',
		{
			resource: 'image',
			operation: 'updateMetadata',
			imageId: "={{ $('Upload Image').item.json.id }}",
			metadata: TAG_REVIEWED,
		},
	],
]);

const uploadId = (node) => `={{ $('${node}').item.json.id }}`;

row(300, SAMPLE_VIDEO, [
	[
		'Upload Video',
		{
			resource: 'video',
			operation: 'uploadVideo',
			binaryPropertyName: 'data',
			options: {
				folder: FOLDER,
				metadata: TAG,
				idempotencyKey: '={{ $execution.id }}:video',
			},
		},
	],
	[
		'Import Video From URL',
		{
			resource: 'video',
			operation: 'importVideo',
			videoUrl: SAMPLE_VIDEO,
			options: { folder: FOLDER, expiresIn: 3600, visibility: 'private', signExpiresIn: 600 },
		},
	],
	['Get Video', { resource: 'video', operation: 'getVideo', videoId: uploadId('Upload Video') }],
	['List Videos', { resource: 'video', operation: 'listVideos', options: { folder: FOLDER, perPage: 5 } }],
	[
		'Update Video',
		{
			resource: 'video',
			operation: 'updateVideo',
			videoId: uploadId('Upload Video'),
			metadata: TAG_REVIEWED,
			options: { folder: FOLDER },
		},
	],
	[
		'Sign Video URLs',
		{
			resource: 'video',
			operation: 'signVideo',
			videoId: uploadId('Import Video From URL'),
			options: { signExpiresIn: 600 },
		},
	],
	[
		'Optimize Video',
		{
			resource: 'video',
			operation: 'optimizeVideo',
			videoId: uploadId('Upload Video'),
			options: { waitForCompletion: true, waitTimeoutSeconds: 300 },
		},
	],
	[
		'Enrich Video',
		{
			resource: 'video',
			operation: 'enrichVideo',
			videoId: uploadId('Upload Video'),
			options: { waitForCompletion: true, waitTimeoutSeconds: 300 },
		},
	],
	['Delete Video', { resource: 'video', operation: 'deleteVideo', videoId: uploadId('Upload Video') }],
]);

row(600, SAMPLE_AUDIO, [
	[
		'Upload Audio',
		{
			resource: 'audio',
			operation: 'uploadAudio',
			binaryPropertyName: 'data',
			options: {
				folder: FOLDER,
				metadata: TAG,
				idempotencyKey: '={{ $execution.id }}:audio',
			},
		},
	],
	[
		'Import Audio From URL',
		{
			resource: 'audio',
			operation: 'importAudio',
			audioUrl: SAMPLE_AUDIO,
			options: { folder: FOLDER, expiresIn: 3600, visibility: 'private', signExpiresIn: 600 },
		},
	],
	['Get Audio', { resource: 'audio', operation: 'getAudio', audioId: uploadId('Upload Audio') }],
	['List Audio', { resource: 'audio', operation: 'listAudio', options: { folder: FOLDER, perPage: 5 } }],
	[
		'Update Audio',
		{
			resource: 'audio',
			operation: 'updateAudio',
			audioId: uploadId('Upload Audio'),
			metadata: TAG_REVIEWED,
			options: { folder: FOLDER },
		},
	],
	[
		'Sign Audio URLs',
		{
			resource: 'audio',
			operation: 'signAudio',
			audioId: uploadId('Import Audio From URL'),
			options: { signExpiresIn: 600 },
		},
	],
	[
		'Enrich Audio',
		{
			resource: 'audio',
			operation: 'enrichAudio',
			audioId: uploadId('Upload Audio'),
			options: { waitForCompletion: true, waitTimeoutSeconds: 300 },
		},
	],
	['Delete Audio', { resource: 'audio', operation: 'deleteAudio', audioId: uploadId('Upload Audio') }],
]);

const workflow = {
	name: 'PixelVault node review: every image, video and audio operation',
	nodes,
	connections,
	settings: { executionOrder: 'v1' },
	pinData: {},
};

writeFileSync(join(here, 'pixelvault-review-workflow.json'), `${JSON.stringify(workflow, null, '\t')}\n`);
console.log(`Wrote ${nodes.filter((n) => n.type === NODE_TYPE).length} PixelVault nodes.`);
