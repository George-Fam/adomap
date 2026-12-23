---
trigger: always_on
paths: README.md, docs/**/*.md, mcp/README.md, extension/overview.md, CONTRIBUTING.md, SECURITY.md
---

# Docs style for adomap

Readers: team leads and developers using Azure DevOps Server or Azure DevOps Services. Many read English as a second language. Write for them.

## Language
- Plain words. Short sentences (aim for under 20 words). One idea per sentence.
- Active voice, present tense. Speak to the reader as "you".
- Say what the reader sees and does, not how the code works. Leave internals to docs/architecture.md.
- Explain a term the first time, or don't use it. Avoid: "leverage", "seamless", "robust", "powerful", "simply", "just", "easily".
- No marketing tone, no emoji, no exclamation marks.
- No em dashes (—). Use a colon, comma, period or parentheses instead. En dashes only in number ranges (1–3).

## Shape
- Lead with what the reader needs most. Each page starts with one line saying what it is for.
- Short paragraphs (1–3 sentences). Use lists and tables when there are three or more parallel items.
- Headings are plain labels ("Sign in", "Install"), sentence case.
- One fact lives in one place. Link to it instead of repeating it.
- Cut anything a reader would not miss.

## Facts and safety
- Do not invent behaviour, options, commands or limits. If unsure, leave a `TODO(check):` note instead of guessing.
- Command names, flags, file names and UI labels must match the code exactly (UI labels are in src/views/).
- Never include real company, server, host or person names, tokens, or URLs with credentials. Use example.com and "Contoso"-style placeholders only if needed; prefer generic wording.
- Keep the read-only promise accurate: adomap never changes work items; the web extension saves only its own shared settings document.
