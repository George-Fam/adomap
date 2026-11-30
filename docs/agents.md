# Agents and models

The model of each agent is set in its file in `.claude/agents/`, so the choice holds in every session. Do not override it per call without the maintainer's approval.

| Agent | Model | Why |
|---|---|---|
| `architect` | opus | The contract is copied into every parallel branch. A mistake costs the most here. |
| `senior-implementer` | opus | Discovery and inference rest on server behaviour that cannot be checked here. Mistakes are subtle. |
| `security-implementer`, `security-reviewer` | opus | Unsafe FFI for Kerberos, TLS and token handling, against a realm that cannot be reached. |
| `implementer`, `reviewer`, `docs-writer`, `coordinator`, `library-researcher` | sonnet | Specified work in separate files, checked by tests. `library-researcher` must mark unconfirmed claims, which a smaller model does less reliably. |
| `researcher` | haiku | Grep-style repository lookups. |

Fable is not assigned. It costs about twice Opus. Use it only for a task that Opus failed after a retry, and only with the maintainer's approval.

Escalation: a worker that fails the same task twice moves up one level (implementer to senior-implementer). The coordinator does this; it never picks a more expensive model than the files define without approval.

Prices and descriptions: Anthropic models overview (<https://platform.claude.com/docs/en/models/overview>). Check them again before changing this page.
