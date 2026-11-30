# Makerbucket implementation plan

Goal: run a lightweight 3D-print model library on the existing homeserver. A family member should be able to upload a print, find it later, inspect its parts in 3D, and download the unchanged originals.

## Architecture

| Area | Initial approach |
| --- | --- |
| HTTP | One stable Rust binary using Tokio, Axum, and Tower HTTP. Serve `/api` and the Vite production build from the same origin. Use Vite's development proxy for local UI work. |
| Data | SQLx with SQLite and versioned migrations. Enable foreign keys and use WAL and a small connection pool. Default native installs keep the database and files under one directory; Docker uses separate host bind mounts for config/database and originals. |
| Library | One shared catalog. A model has a title, optional notes and category, zero or more tags, and one or more STL, 3MF, STEP/STP, or SolidCraft (`.sc`) files with optional picture and text attachments. Start with flat categories and use tags for cross-cutting groups. |
| Originals | Store files on disk under generated keys. Retain their original names as metadata and stream uploads and downloads. |
| Frontend | React 19+, TypeScript, Vite 8 with Rolldown, the official React plugin, Oxlint, Oxfmt, and Tailwind CSS 4.2+. Use `@fluxui-dev/react` and `FluxProvider` as described in the [Vite installation guide](https://fluxui.dev/react/docs/installation). |
| 3D | Lazy-load Three.js and each format loader for interactive viewing. Tessellate STEP in a disposable browser worker with Open CASCADE WebAssembly. Serve persistent static card thumbnails from SQLite. |
| AI | Optional, on-demand requests to one explicitly configured OpenAI-compatible endpoint; favor an existing local or LAN endpoint if available. Makerbucket does not ship or start a model server. |

## Implementation checklist

### 1. Scaffold the app

- [x] Set up `backend/` for Rust and `frontend/` for React. Build a small Flux UI shell and an HTTP health endpoint.
- [x] Add listen address, data directory, and frontend build path configuration. Default to loopback and document binding to a LAN address.
- [x] Verify that one production process serves both the frontend and API, including a direct visit to a frontend detail URL.
- [x] Upgrade to Vite 8, Oxlint, and Oxfmt; verify the production build through Chromium.

### 2. Build the model library

- [x] Add SQLite models and files, a paginated list, and search by title and filename. Start with SQLite queries and profile before adding full-text indexing.
- [x] Upload one or more binary or ASCII STLs as one model and download the original bytes and filenames.
- [x] Download a model's parts and attachments as one ZIP with portable, unique names. Build and serve one uncompressed ZIP at a time from a temporary file on the library filesystem, using fixed-size copy buffers and ZIP64 when needed. This uses temporary disk space roughly equal to the originals. Physical deletion waits for the copy to finish, then can proceed while the browser is still downloading.
- [x] Verify mixed STL, 3MF, STEP, and STP uploads, original downloads, and rejection of mislabeled files.
- [x] Store and download SolidCraft `.sc` designs, including models without a previewable export.
- [x] Cap bytes per file and per request, file counts, and concurrent uploads. Stage uploads and drop staged files on request failure; publish each model and its files in one SQLite transaction.
- [x] Build the upload, browse, and model detail pages with Flux components.
- [x] Verify that a failed multi-file upload leaves no partial catalog entry or staged files, and that concurrent uploads do not overwrite originals.
- [x] Add model renaming and searchable notes. Verify migration of an existing library and that a stale edit cannot overwrite a newer save.
- [x] Append parts and attachments to existing models, publishing a whole batch together and enforcing the per-model file limit across concurrent appends.
- [x] Delete models and their files. Retry interrupted model directory cleanup when the service starts.
- [x] Delete individual parts and attachments, keeping at least one 3D file per model and retrying interrupted file cleanup on startup.
- [x] Record staged uploads before creating their directories and reclaim interrupted uploads on startup. Uploads from before this tracking was introduced have no ownership record and are left alone.
- [x] Add manual model tags, tag search, and a browsable list of tags with exact library filtering.
- [x] Manage the shared tag catalog and autocomplete existing tags when assigning them to a model.
- [x] Add categories; let users manage them without AI and search or filter by them, including browsing uncategorized models.
- [x] Sort the library by name or date added while preserving search and filters through pagination.
- [x] Mark shared model favorites and browse them with the existing library search, filters, and sorting.

### 3. Add thumbnails and interactive previews

Thingport's reference points are `frontend/src/components/media/ModelViewer/index.tsx`, `frontend/src/utils/modelLoaders.ts`, and `frontend/src/utils/modelSnapshotCache.ts`. It uses Three.js directly for both the viewer and card snapshots.

- [x] Let the user pick a file on the model page. Fit the camera to the geometry and provide orbit, pan, zoom, and reset.
- [x] Verify standard 3MF and STEP/STP previews and that STEP WebAssembly only loads on demand.
- [x] Render on demand and release geometry, material, controls, and renderer resources when leaving the viewer or switching parts.
- [x] Verify binary and ASCII models, multipart navigation, malformed and oversized meshes, and the unsupported-WebGL fallback in Chromium. Verify that downloads stay available when rendering fails.
- [x] Generate static card thumbnails in a sequential server-side worker, queue uploads and replacements in SQLite, and backfill existing models on upgrade. Show placeholders for failed or oversized previews.
- [x] Prefer the first picture attachment within the preview limit on library cards, falling back to the 3D thumbnail if the picture is missing or fails to load.
- [x] Let users choose an eligible picture as a shared card cover or switch back to automatic selection.

Visible cards use existing PNG, JPEG, WebP, or GIF attachments up to 24 MiB. A manual cover references an existing attachment without changing file order; automatic selection uses the first eligible picture in file order. The browser decodes the original picture, so memory depends on its dimensions; cards remove the image when they leave the viewport and the app does not cache decoded photos. The 3D thumbnail uses the first STL, 3MF, or STEP/STP file if it is up to 24 MiB and is stored as a 240 × 160 PNG of at most 256 KiB in SQLite. A Tokio worker sleeps when the durable queue is empty and launches one short-lived render process at a time using the same binary. A job times out after 35 seconds, and the render process has a 384 MiB virtual-memory limit on Linux. Failed jobs leave a placeholder or cover photo. Interactive viewing remains available through the browser's format loaders.

### 4. Add AI-assisted organization

Thingport's `backend/src/services/aiCategorizationService.ts` provides the reference for category review. Makerbucket also suggests tags and runs only on manual request. The server shares one HTTP client and allows two in-flight provider requests, each with bounded catalog choices and a 16 KiB response limit; review drafts live in the browser.

- [x] Put a **Suggest organization** action on a model page. Use the title, model filenames, current category, existing tags, and optional notes to suggest one existing category or no match, plus a small set of tags. Prefer reusing existing tags.
- [x] Show an editable draft with Apply and Dismiss. Revalidate the draft on Apply and detect if the model metadata changed while the draft was open. Add suggested tags without removing existing ones. Applying a suggestion changes metadata only.
- [x] Configure the endpoint, model ID, and any API key on the server. Send only the documented model metadata and category and tag choices; no model file bytes or previews. Keep the action unavailable until configured. Limit concurrent requests, set timeouts, and surface provider failures without changing saved metadata.
- [x] Request organization suggestions for up to eight selected models on the current library page. Reuse the single-model API one request at a time, allow stopping and retrying, and require review and Apply for each draft.

### 5. Deploy and verify on the homeserver

- [x] Document how to build and run the prototype as one service with a persistent data directory and a LAN-only address.
- [x] Run the prototype on the homeserver's LAN address. Verify the live UI from the host and exercise the core flows with a separate test library.
- [x] Test the documented stopped-service backup and restore to a separate data directory.
- [x] Add a Docker Compose deployment with separate `/config` and library bind mounts and document USB mount ordering and migration.
- [ ] Measure idle and peak server and browser memory with representative models, then tune page size, concurrency, and preview limits.
- [ ] Verify the full library, metadata, and AI review workflows from another device on the LAN.

The preview runs as the transient user service `makerbucket-preview.service` at [http://192.168.4.63:28473](http://192.168.4.63:28473), using `data/` in the project directory. The release process used about 7 MiB RSS at idle with an empty library; larger libraries and peak usage still need measurement.

## Deferred decisions

- If an existing Thingport library needs to move, use a separate, one-time local import. Inventory what is available on disk and map original model files, titles, notes, categories, and tags where possible. Confirm which old libraries should be combined before importing; no live PostgreSQL dependency belongs in Makerbucket.
- Revisit slicer-specific 3MF previews, including Bambu projects with separate object parts or multiple build plates, with sample files from the household.
- Revisit local collections, folder trees for browsing the library, and multi-model bulk import after testing the basic catalog with the household's files.
