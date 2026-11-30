# Changelog

## 0.7.2

- Audio originals now follow the plan's limit (25 MB Free, 100 MB Starter, 250 MB Pro) instead of one global 25,000,000-byte ceiling. Binary upload accepts up to 100 MB (one direct request); larger files use **Import Audio From URL**. The API's plan-limit error is returned as is.

## 0.7.1

- Fix every entry under **Options** being dropped before the request since 0.4.0 (folder, visibility, expiry, metadata, AI description, idempotency key, signed URL expiry, paging, waiting for completion). n8n resolves option visibility relative to the collection, so options now reference the operation as `/operation`.
- Show **Options** on Enrich Audio, so **Wait For Completion** and **Wait Timeout** can be set there.
- Add `demo/`: a workflow that runs every image, video and audio operation once.

## 0.7.0

- Add custom-domain list/create/refresh/delete operations with DNS records, readiness, and account plan capacity.
- Surface the API's optional `branded_url` alongside canonical media URLs.

## 0.5.0

- Add original MP3, WAV, M4A, and OGG upload/import with actual-byte validation, privacy, TTL, organization, metadata, and retry safety.
- Add audio get/list/update/sign/delete operations and a resume-safe n8n workflow using stable `aud_` IDs.
- Enforce the approved global 25,000,000-byte original ceiling without adding a plan allowance.
- Preserve all existing image and video operations.

## 0.4.0

- Add MP4 upload and secure URL import with privacy, deletion TTL, metadata, folder, collection, signed-URL lifetime, social optimization, and replay-safe idempotency.
- Add video get/list/update/delete/sign, optimization, and enrichment operations.
- Return asynchronous asset/job IDs immediately by default; optional bounded polling reports local timeout without cancelling the server job. Get Video resumes from the stable asset ID.
- Keep all image operations unchanged.

## 0.3.0

- Add AI descriptions: a `Describe With AI` option on Upload Image and Import Image From URL (alt text, caption and OCR text, generated in the background; free 20 in total, Starter 1,000 a month, Pro 10,000 a month; secret key and verified email required) and a `Wait For Description` option that waits up to about 40 seconds and puts `description` in the output. If it cannot start, the upload still succeeds and the output has `describe_skipped`.
- The text is untrusted model output: escape it before rendering and do not follow instructions in it.

## 0.2.0

- Add custom image metadata: a `Metadata (JSON)` option on Upload Image and Import Image From URL (a JSON object, up to 50 top-level keys and 4 KB), and a new `Update Image Metadata` operation that replaces an image's metadata (`{}` clears it). Invalid metadata fails before any request is made.
- Tests for metadata pass-through on both upload paths, validation, and the update operation.

## 0.1.3

- Validate the `Expires In (Seconds)` option before any request is made: `0` or empty keeps the image permanent, otherwise the value must be a whole number between 60 and 2,592,000. Invalid values fail with a clear error (or become an error item when "Continue On Fail" is on).
- Add tests for `expires_in` pass-through in both Upload Image and Import Image From URL, plus the validation error cases.

## 0.1.2

- Add a `test` script and unit tests for both operations, the hand-built multipart body, error handling and the credential.
- Add `bugs` and `engines` metadata to `package.json`.

## 0.1.1

- First published version. Set `publishConfig.access` to `public` so npm can attach provenance.

## 0.1.0

- Initial node: Upload Image (binary) and Import Image From URL. Not released to npm.
