# Working on Makerbucket

Follow [AGENTS.md](AGENTS.md) for project conventions and keep the checklist in [PLAN.md](PLAN.md) current.

Use modern React tooling and prefer the Vite ecosystem. Use Vite 8 (the Rolldown-based release), the official Vite React plugin, Oxlint for linting, and Oxfmt for formatting. Prefer the latest compatible stable versions and update the lockfile when upgrading.

The current app uses normal links and server-served pages. If it needs client-side routing, use TanStack Router; TanStack Query is for server-state fetching and caching.

## Rebuilding the app

Whenever rebuilding Makerbucket, always rebuild both the frontend and backend from the same checkout, even if only one changed. For the native preview, run `npm --prefix frontend run build` and `cargo build --release --locked --manifest-path backend/Cargo.toml` from the project root, then restart `makerbucket-preview.service` after both builds succeed.

## Release tags

Use [Semantic Versioning](https://semver.org/) for release tags in the form `vMAJOR.MINOR.PATCH`: increment PATCH for backward-compatible fixes, MINOR for backward-compatible features, and MAJOR for breaking changes. Push the tag to trigger the container release workflow.
