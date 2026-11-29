# Makerbucket

Makerbucket is a self-hosted 3D-print model library for a household, based on [Thingport](https://github.com/TautvydasDerzinskas/Thingport). Everyone on the household network shares one library.

**Status:** Working prototype. Upload STL, 3MF, STEP, and STP files together in one model, with optional PNG, JPEG, WebP, GIF, TXT, and Markdown attachments. Edit model names and notes, assign one category and multiple tags, preview parts and attachments, and download originals. Search by name, notes, filename, tag, or category; filter by tag or category; and sort by name or date added. Use **Tags** and **Categories** to manage and browse the shared labels. See the [project checklist](PLAN.md) for what’s next.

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
| `MAKERBUCKET_DATA_DIR` | `data/` |
| `MAKERBUCKET_WEB_DIR` | `frontend/dist/` |

To back up your library, stop Makerbucket and copy the entire data directory. To restore, start Makerbucket with `MAKERBUCKET_DATA_DIR` pointing at the restored copy.

## Scope

The Three.js viewer supports orbit, pan, zoom, and reset. It handles binary and ASCII STL, standard 3MF models, and STEP/STP geometry. STEP tessellation runs in a browser worker and loads WebAssembly only when needed. Files over 24 MiB, overly complex models, and 3MF projects with unsupported slicer features can still be downloaded as originals. Thumbnails and optional AI organization are planned.

Makerbucket has no accounts or sign-in. Website import and playlist syncing, OpenSCAD, mesh editing, and AI-assisted design are outside the project scope.

## Stack and deployment

- **Server:** Rust, Tokio, Axum, and SQLite. SQLite stores library metadata; originals live on disk.
- **UI:** React 19+, TypeScript, Vite 8 with Rolldown and the official React plugin, and [Flux UI for React](https://fluxui.dev/react/docs/installation) with Tailwind CSS 4.2+. Three.js loads when needed for previews.
- **Homeserver:** One Rust service serves both the API and the built frontend on a configurable address and port. No nginx, Node.js runtime, or separate database service is needed.

The deployment goal is low idle RAM: stream files, render 3D previews in the browser, and run AI only on request through an explicitly configured endpoint.

## Frontend development

Prefer the Vite ecosystem and the latest compatible stable releases of Vite, Oxlint, and Oxfmt. From `frontend/`, run `npm run dev` for the Vite development server, `npm run lint` for Oxlint, `npm run format` for Oxfmt, and `npm run typecheck` for TypeScript. The dev server proxies API calls to the Rust backend on the default loopback port.

The current app uses regular links. If client-side routing becomes useful, use TanStack Router. TanStack Query is for fetching and caching server data.
