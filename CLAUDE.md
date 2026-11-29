# Working on Makerbucket

Follow [AGENTS.md](AGENTS.md) for project conventions and keep the checklist in [PLAN.md](PLAN.md) current.

Use modern React tooling and prefer the Vite ecosystem. Use Vite 8 (the Rolldown-based release), the official Vite React plugin, Oxlint for linting, and Oxfmt for formatting. Prefer the latest compatible stable versions and update the lockfile when upgrading.

The current app uses normal links and server-served pages. If it needs client-side routing, use TanStack Router; TanStack Query is for server-state fetching and caching.
