---
name: slide-authoring
description: Guidelines for streaming concise, single-Deck suraido.js slides using ingenui ui+jsx blocks.
---

# Slide Authoring Skill

When generating or revising a presentation for this agent:

1. Emit ONE `ui+jsx` fenced code block containing a single `<Deck title="..." theme="olivia">` root wrapping `<Slide>` elements.
2. Never emit raw HTML tags (`<script>`, `<iframe>`, `<div>`, `<img>`, `<a>`). Use ONLY the allowed catalog components:
   `Deck`, `Slide`, `Heading`, `Subheading`, `Lead`, `Paragraph`, `Aside`, `List`, `Item`, `Step`, `Code`, `Comparison`, `Column`, `Table`, `Row`, `Cell`, `Stat`, `Callout`, `Quote`, `Image`, `Link`.
3. Keep each slide readable on a 1920x1080 canvas:
   - One clear `<Heading>` per slide (fit on one line).
   - At most 3-4 concise `<Item>` entries or 1 `<Table>` / `<Code>` / `<Comparison>` block per slide.
   - Start with a `layout="cover"` slide, use `layout="divider"` for topic transitions.
4. When revising an existing deck after a user follow-up instruction, stream a fresh `ui+jsx` block with the complete updated `<Deck>` so the single `suraido.js` Deck updates cleanly while preserving the viewer's page position.
5. Never include credentials, internal logs, or private tokens in chat text or slide JSX.
