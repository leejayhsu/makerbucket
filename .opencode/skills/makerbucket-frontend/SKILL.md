---
name: Makerbucket Frontend
description: Apply Makerbucket's frontend design preferences when building, styling, or reviewing UI.
---

# Frontend design preferences

## Badges

Use the official [Flux UI React `Badge`](https://fluxui.dev/react/components/badge) from `@fluxui-dev/react` with its default, slightly rounded corners. Omit the `rounded` prop and avoid CSS that makes badges pill-shaped. Use this shape for tags, categories, counts, and removable badges.

## Text links

Do not underline text links, including on hover or focus. Use color or a background change for hover feedback, and keep a visible keyboard focus indicator.

## Action icons

Prefer icons over visible text for actions with widely recognized symbols, such as a heart for favorites, a pencil for edit, a download arrow, or a trash can for delete. Use Flux UI icons and give icon-only controls an accessible name and a tooltip on hover and keyboard focus. Keep visible text for actions whose icon would be ambiguous.

Add future frontend design preferences here as they are established.
