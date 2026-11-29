---
name: Makerbucket Frontend
description: Apply Makerbucket's frontend design preferences when building, styling, or reviewing UI.
---

# Frontend design preferences

## Badges

Use the official [Flux UI React `Badge`](https://fluxui.dev/react/components/badge) from `@fluxui-dev/react` with its default, slightly rounded corners. Omit the `rounded` prop and avoid CSS that makes badges pill-shaped. Use this shape for tags, categories, counts, and removable badges.

## Dropdowns

Favor the [Flux UI React `Dropdown`](https://fluxui.dev/react/components/dropdown) over native dropdowns. Follow the example styling: use a default Flux `Button` with a trailing `ChevronDownIcon`, and use `Dropdown.RadioGroup` for mutually exclusive options such as sort order.

## Text links

Do not underline text links, including on hover or focus. Use color or a background change for hover feedback, and keep a visible keyboard focus indicator.

## Action icons

Prefer icons over visible text for actions with widely recognized symbols, such as a heart for favorites, a pencil for edit, a download arrow, or a trash can for delete. Use Flux UI icons and give icon-only controls an accessible name and a tooltip on hover and keyboard focus. Keep visible text for actions whose icon would be ambiguous.

Add future frontend design preferences here as they are established.

## Destructive confirmations

Use the [Flux UI React `Modal` confirmation pattern](https://fluxui.dev/react/components/modal#confirmation) for destructive actions. Explain what will be deleted, provide a Cancel button and a clearly labeled danger button, and avoid native `window.confirm` dialogs.
