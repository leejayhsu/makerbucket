# Makerbucket

Makerbucket is a self-hosted 3D-print model library for a household, based on [Thingport](https://github.com/TautvydasDerzinskas/Thingport). Everyone on the household network shares one library.

**Status:** Working prototype. Upload STL, 3MF, STEP/STP, and SolidCraft (`.sc`) files together in one model, with optional PNG, JPEG, WebP, GIF, TXT, and Markdown attachments. Use **Add files** on a model page to append more parts or attachments. Edit model names and notes, assign one category and multiple tags, preview supported parts and attachments, and download originals. Search by name, notes, filename, tag, or category; filter by tag or category; and sort by name or date added. Use **Tags** and **Categories** to manage and browse the shared labels. See the [project checklist](PLAN.md) for what’s next.

Name sorting compares digits by numeric value: `Part 2` comes before `Part 10` in ascending order, even across pages. Leading zeros do not change a number's value.

Under **Add a model**, drop one folder onto the file drop zone or select it with **Browse folder** to import it as one model. Makerbucket includes supported files from every subfolder, skips unsupported files, and uses the selected folder's name if you leave the model name blank. The file list shows paths relative to that folder, so two files named `bracket.stl` in different subfolders stay distinct.

On a model page, use **Download all as ZIP** to save all parts and attachments together with their original bytes. The archive preserves subfolders from a folder upload and adds numbered suffixes when names would collide during extraction. Individual downloads still use the original filenames.

Select the heart on a model page to add or remove a shared favorite. In the library, choose **Select models** and tick up to eight on the current page. The heart offers **Remove from Favorites** when every selected model is a favorite, and **Add to Favorites** otherwise. If some updates fail, use the heart again to retry those updates. In the model library, open **Filters** to show only favorites, choose a category, or select tags. Removing favorites from that view refreshes the list. Models must have all selected tags. Open search with the magnifying glass in the header. You can bookmark the library with its search, filters, and sort settings.

Use the pencil next to the model title to rename it, then click Save or press Enter. Notes save after one second of inactivity, and tag and category changes save as soon as you select or remove them.

On a model page, use **Card cover** under **Files and attachments** to choose a picture for the shared library card. Choose **Automatic (first eligible picture)** to restore file-order selection. Deleting the chosen picture also restores automatic selection.

Use the trash can next to a part or attachment to remove it from a model. Each model must keep at least one 3D file. To remove an entire model, use the trash can next to the heart in the page heading. This permanently deletes its parts and attachments and leaves shared tags and categories available for other models.

On **Tags**, choose **Start a tag merge**, pick an existing tag to keep and up to 24 source tags, then choose **Review merge**. The review lists which tags will be deleted and how many distinct models will have the kept tag. Confirming replaces the source tags across the shared library without deleting any models or files or changing categories. A merge cannot be undone.

Open **Storage** to see the library's file counts and original sizes, split by 3D parts and attachments.

## Run the prototype

From the project root, with current stable Rust and Node.js 24 LTS (see `.nvmrc`; Node.js 22.12+ also works):

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo build --release --locked --manifest-path backend/Cargo.toml
./backend/target/release/makerbucket
```

Open <http://127.0.0.1:28473>. To let family devices connect, set `MAKERBUCKET_LISTEN` to the homeserver's LAN IP and port (for example, `192.168.1.50:28473`) before starting the binary. Anyone who can reach the service can change the shared library, so keep it on your trusted network.

| Setting | Default (relative to the working directory where applicable) |
| --- | --- |
| `MAKERBUCKET_LISTEN` | `127.0.0.1:28473` |
| `MAKERBUCKET_DATA_DIR` | `data/` (base directory for the other storage defaults) |
| `MAKERBUCKET_CONFIG_DIR` | `$MAKERBUCKET_DATA_DIR` (contains `settings.toml` and `library.sqlite3`) |
| `MAKERBUCKET_LIBRARY_DIR` | `$MAKERBUCKET_DATA_DIR/files` (contains originals; an explicit directory must already exist) |
| `MAKERBUCKET_WEB_DIR` | `frontend/dist/` |

You can create an optional `settings.toml` in the config directory. Changes take effect on restart; `MAKERBUCKET_LISTEN` and `MAKERBUCKET_WEB_DIR` override the corresponding file settings. Relative paths are resolved from the working directory. Set storage locations through the environment or Docker mounts.

```toml
listen = "127.0.0.1:28473"
web_dir = "frontend/dist"
```

### Optional AI organization

To enable AI organization, add an `[ai]` section to `settings.toml` and restart Makerbucket:

```toml
[ai]
endpoint = "http://127.0.0.1:11434/v1/chat/completions"
model = "your-model-id"
# api_key = "your-provider-key" # Omit if the provider does not require a key.
```

Use the full OpenAI-compatible chat completions URL. The provider must return a JSON object as the chat reply. The endpoint, model ID, and optional bearer key stay on the server. In Docker, use an address reachable from the container; `127.0.0.1` refers to the container itself.

On a model page, choose **Suggest organization**. In the library, choose **Select models**, select up to eight models on the current page, and choose **Request suggestions**. The batch requests one suggestion at a time. You can stop the batch, keep reviewing completed drafts, and retry individual requests. Leaving the page discards unapplied drafts.

Requesting a suggestion sends the saved model name, 3D filenames, notes if present, current category and tags, and up to 100 category choices and 200 shared tag choices in alphabetical order. Makerbucket sends no originals, previews, or attachment names or contents. Choose a local or LAN provider to keep this metadata on your network. Makerbucket allows two requests at a time, with a 30-second timeout and a 16 KiB response limit.

Review and edit the proposed category and up to five tags before choosing **Apply** or **Dismiss** for each model. No category match keeps the current category. Applying retains the model's existing tags; new names in the draft become shared tags. If the model changed while the draft was open, dismiss it and request a fresh suggestion (reload first on a model page). Manual editing stays available without AI.

## Run with Docker Compose

The included [`compose.yaml`](compose.yaml) uses two host bind mounts, like Radarr and Sonarr: `/config` for settings and SQLite, and `/data/media/3d-print/makerbucket` for the original files and attachments. You can put `/config` on the system disk and the library on a USB drive. If you manage your own Compose file, you can also bind a shared data root (such as `/mnt/hd1/data`) to `/data`; the image uses the same library subdirectory.

Create both host directories while the drive is mounted and give the configured UID and GID write access to each. Create a `.env` next to `compose.yaml`, for example:

```dotenv
MAKERBUCKET_IMAGE=ghcr.io/leejayhsu/makerbucket:v1.0.0
MAKERBUCKET_CONFIG_PATH=/docker/appdata/makerbucket
MAKERBUCKET_LIBRARY_PATH=/mnt/hd1/data/media/3d-print/makerbucket
PUID=1000
PGID=1000
```

Set `MAKERBUCKET_IMAGE` to a published version. Run `docker compose pull` followed by `docker compose up -d` and open <http://127.0.0.1:28473>. To upgrade, change the version tag in `.env` and repeat those commands. To publish the port on your LAN, set `MAKERBUCKET_HOST_IP` to the server's LAN IP; use `MAKERBUCKET_HOST_PORT` to change the published port. The image listens on `0.0.0.0:28473` inside the container.

To run a local build instead, run `docker build -t makerbucket:local .` and `MAKERBUCKET_IMAGE=makerbucket:local docker compose up -d`.

### Publish a container release

Push a Git tag in the form `vX.Y.Z` from the commit you want to release:

```sh
git tag -a v1.0.1 -m "Release v1.0.1"
git push origin v1.0.1
```

The [Publish container workflow](.github/workflows/container-release.yml) builds and checks the `linux/amd64` image, then pushes it to GitHub Container Registry with the exact Git tag. A GitHub Release entry is optional. New GHCR packages start private. For a private package, sign in on the home server with `docker login ghcr.io` using a GitHub personal access token (classic) with `read:packages`; a public package can be pulled without signing in.

### USB drives and boot

Compose will not create missing bind source directories. Before starting manually, check that the drive is mounted (for example, `mountpoint /mnt/hd1`); an existing directory alone doesn't prove the drive is attached. For automatic startup, configure the drive as a systemd mount (for example via `/etc/fstab`) and use a host service to order startup after it. The Compose file leaves container auto-restart off so Docker can't bypass the mount check at boot. Example service, with the project path and mount point adjusted to your host:

```ini
[Unit]
Requires=docker.service
After=docker.service
RequiresMountsFor=/mnt/hd1
AssertPathIsMountPoint=/mnt/hd1

[Service]
WorkingDirectory=/opt/makerbucket
ExecStart=/usr/bin/docker compose up --exit-code-from makerbucket
ExecStop=/usr/bin/docker compose down
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Pull the configured image with `docker compose pull` before enabling the service.

### Move or back up an existing library

To move from the default native layout, stop Makerbucket. Copy `data/library.sqlite3`, any accompanying `library.sqlite3-wal` or `library.sqlite3-shm` files, and `data/settings.toml` if present into the host config directory. Copy the **contents** of `data/files/` directly into the host library directory, preserving the model subdirectories. If the container runs as a different UID or GID, update permissions on the copied database and originals too: the app needs to write to SQLite and enter each model directory. Then start the app and check that an existing model downloads.

For a complete backup, stop Makerbucket and copy both directories together (or copy the entire `data/` directory for an unchanged native install). Restore both from the same backup and point Makerbucket at the restored directories.

## Scope

The Three.js viewer supports orbit, pan, zoom, and reset. It handles binary and ASCII STL, standard 3MF models, and STEP/STP geometry. STEP tessellation in the viewer runs in a browser worker and loads WebAssembly only when needed. A model can contain just a SolidCraft `.sc` file. Download it to reopen the original design in SolidCraft, and add an STL, 3MF, or STEP export if you want a preview in Makerbucket.

Library cards load static images as they scroll into view. **Photos first** shows the chosen cover or the first eligible PNG, JPEG, WebP, or GIF attachment, with a thumbnail of the first STL, 3MF, or STEP/STP file as fallback. **3D renders first** reverses that preference. The choice is saved in this browser. Makerbucket generates thumbnails one at a time in the background after upload and for existing models on upgrade. Thumbnails are saved in SQLite and shared across devices. Files over 24 MiB and models too complex or unsupported for thumbnail rendering show a cover or placeholder. Originals remain downloadable.

Makerbucket has no accounts or sign-in. Website import and playlist syncing, OpenSCAD, mesh editing, and AI-assisted design are outside the project scope.

## Stack and deployment

- **Server:** Rust, Tokio, Axum, and SQLite. SQLite stores library metadata; originals live on disk.
- **UI:** React 19+, TypeScript, Vite 8 with Rolldown and the official React plugin, and [Flux UI for React](https://fluxui.dev/react/docs/installation) with Tailwind CSS 4.2+. Three.js loads when needed for previews.
- **Homeserver:** One Rust service serves both the API and the built frontend on a configurable address and port. No nginx, Node.js runtime, or separate database service is needed.

The deployment goal is low idle RAM: stream files, render interactive previews in the browser, run thumbnail rendering only when work is queued, and run AI only on request through an explicitly configured endpoint.

## Frontend development

Prefer the Vite ecosystem and the latest compatible stable releases of Vite, Oxlint, and Oxfmt. From `frontend/`, run `npm run dev` for the Vite development server, `npm run lint` for Oxlint, `npm run format` for Oxfmt, and `npm run typecheck` for TypeScript. The dev server proxies API calls to the Rust backend on the default loopback port.

The current app uses regular links. If client-side routing becomes useful, use TanStack Router. TanStack Query is for fetching and caching server data.
