---
name: slide-authoring
description: Guidelines for streaming concise, single-Deck suraido.js slides using ingenui ui+jsx blocks.
---

# Slide Authoring Skill

When generating or revising a presentation for this agent:

1. Emit ONE `ui+jsx` fenced code block containing a single `<Deck title="..." theme="olivia">` root wrapping `<Slide>` elements.
2. Never emit raw HTML tags (`<script>`, `<iframe>`, `<div>`, `<img>`, `<a>`). Use ONLY the allowed catalog components:
   `Deck`, `Slide`, `Heading`, `Subheading`, `Lead`, `Paragraph`, `Aside`, `List`, `Item`, `Step`, `Code`, `Comparison`, `Column`, `Table`, `Row`, `Cell`, `Stat`, `Callout`, `Quote`, `Image`, `Link`, `Post`.
3. Keep each slide readable on a 1920x1080 canvas:
   - One clear `<Heading>` per slide (fit on one line).
   - At most 3-4 concise `<Item>` entries or 1 `<Table>` / `<Code>` / `<Comparison>` block per slide.
   - Start with a `layout="cover"` slide, use `layout="divider"` for topic transitions.
4. To show an X (Twitter) post, write `<Post url="https://x.com/<user>/status/<id>" />` with a URL the user gave you. It is drawn as a text card (words, author, date) read by the Worker; X's embed script never runs. Do not invent post URLs or retype the post's text yourself, and give it a slide of its own or one column.
5. When revising an existing deck after a user follow-up instruction, stream a fresh `ui+jsx` block with the complete updated `<Deck>` so the single `suraido.js` Deck updates cleanly while preserving the viewer's page position.
6. Never include credentials, internal logs, or private tokens in chat text or slide JSX.
