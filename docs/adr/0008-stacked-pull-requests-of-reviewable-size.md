# 0008: Stacked pull requests of reviewable size

Status: Accepted
Date: 2026-12-21

## Context

Code review effectiveness drops sharply beyond about 200 to 400 changed lines at a time. Large pull requests hide bugs, mix unrelated concerns, and stall review.

## Decision

Pull requests contain one commit each and are stacked so each PR's base is the previous PR's branch. The maintainer merges the stack bottom-up using merge commits, with no rebases.

Logic PRs aim for about 400 changed lines and one concept, going up to about 800 lines only with an explicit reason in the description (a piece that cannot land half-done); tests that belong to the code stay in the same PR. Mechanical changes (codemods, renames, deletions, generated files, lockfiles) go in separate PRs labeled with the command or script that produced them and may be larger. Security-sensitive changes (tokens, CSP, auth) always get small PRs of their own.

## Alternatives considered

- One large PR per feature: too large to review thoroughly, so defects slip through.
- Squash merges on stacked branches: rewrites commit history and forces rebases across every branch above it.

## Consequences

- Good: each PR stays focused and reviewable, security changes get dedicated scrutiny, and stacked branches merge cleanly without rebasing.
- Bad: multi-step features require managing a stack of branches and merging them in order.
