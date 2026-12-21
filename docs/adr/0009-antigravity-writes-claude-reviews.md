# 0009: Antigravity writes, Claude reviews

Status: Accepted
Date: 2026-12-21

## Context

Language models are weaker reviewers of their own output, and models from the same family share similar blind spots. Splitting authoring and review across two different model families improves defect detection for both code and written text.

## Decision

Writing and review are split between two model families (`AGENTS.md`): Antigravity (Gemini) writes all documentation, code comments, and on-screen UI text, while Claude writes code. Claude dictates the decisions and facts for written text and reviews Antigravity's text against the code; Antigravity reviews Claude's code changes. All code, comments, docs, and commit messages are written in English with no em dashes.

## Alternatives considered

- One model doing both writing and review: suffers from self-review blind spots.
- Adding a second reviewer from the same model family: shares blind spots with the author.

## Consequences

- Good: cross-family review catches defects and wording mismatches that a single model misses.
- Bad: handoffs between authoring and review take extra coordination steps.
