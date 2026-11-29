# Working on Makerbucket

Read `README.md` for product scope and `PLAN.md` for implementation order. The upstream reference checkout is `~/code/Thingport`; use it to verify behavior. Thingport is AGPL-3.0-only. Preserve applicable notices and account for the license before reusing upstream code.

## Commits

- Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) for all commit messages: `type(scope): description`. Omit the scope when it does not add useful context.

## Product boundaries

- Build one shared household library for STL, 3MF, and STEP/STP files. Do not add sign-in, accounts, ownership, roles, or other per-user data.
- Keep manual upload, metadata editing, search, and download usable without AI. AI is for organizing existing models; suggestions require review before they change library metadata.
- Keep interactive viewing read-only. Leave CAD, OpenSCAD, mesh editing, AI design, and third-party model-site integrations out of scope.

## Implementation defaults

- Use stable Rust with Tokio and Axum. Serve the built React frontend and API on one origin from the Rust service. Support ordinary HTTP on the trusted LAN; avoid browser features that require a secure context for core flows.
- Use SQLite migrations and a small connection pool. Stream originals to and from app-managed storage, enforce upload limits, and treat uploaded filenames as labels rather than storage paths.
- Prefer low idle RAM and bounded work: paginate the library, limit concurrent imports and previews, and avoid idle workers and heavyweight sidecar services. Note any material memory trade-off in the plan.
- Use React, TypeScript, Vite 8 with Rolldown and the official Vite React plugin, and `@fluxui-dev/react`. Prefer the Vite ecosystem and keep Vite, Oxlint, and Oxfmt on the latest compatible stable releases. Use TanStack Router if client-side routing becomes necessary.
- Load the `makerbucket-frontend` skill for UI work. Use Flux badges with their default corner radius; omit the `rounded` prop.
- Use Three.js directly, load format-specific preview code on demand, and dispose of viewer resources when their UI closes.
- Keep AI optional and server-side. Send only model metadata needed for categorization and tagging; keep endpoint credentials out of the browser and validate suggestions before displaying or applying them.

## Verification

Run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` for Rust changes. In `frontend/`, run `npm run lint`, `npm run format:check`, `npm run typecheck`, and `npm run build` for UI changes. For changes to storage, previews, or deployment, verify the affected flow through the running app.
