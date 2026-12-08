# Architecture

adomap is a read-only Tauri 2 desktop app structured as a **hexagonal (ports and adapters)** Rust backend paired with a zero-framework layered TypeScript frontend.

![Architecture diagram](images/architecture.svg)

## Layers

### Backend (`src-tauri/src/`)

Dependencies point inwards: `commands -> services -> domain`, and `infra` implements the traits in `services/ports.rs`. Adapters never import each other.

| Layer | Responsibility |
|---|---|
| `domain/` | Pure types and rules (`WorkItem`, `Profile`, `Settings`, `Secret`, `infer`, `AppError`). No I/O. |
| `services/` | `AppService` use cases and port traits (`WorkItemSource`, `ProcessSource`, `Authenticator`, `AuthExchange`, `AuthFactory`, `SecretStore`, `SettingsStore`, `ProfileStore`, `CacheStore`, `PresetCatalog`). |
| `infra/` | Concrete adapters: `azure_devops/` (HTTP allowlist, WIQL + `workitemsbatch`, process discovery), `auth/` (PAT Basic), `secret_store.rs` (OS keyring), `file_store.rs` (0700/0600 JSON), `presets.rs` (bundled JSON presets). |
| `commands/` | Thin Tauri command handles wired in `lib.rs`. No business logic. |

### Frontend (`src/`)

Each layer knows only the layers below it: `views -> state / domain -> api`.

| Layer | Responsibility |
|---|---|
| `api/` | `client.ts`: the host-neutral `Client` interface the store takes. `commands.ts`: its Tauri `invoke` implementation. `ts-rs` types in `api/generated/` (never edited by hand). |
| `domain/` | Pure projections (`mapModel.ts`, `workspace.ts`): hierarchy grouping, rolled-up links, readiness, filters, totals. |
| `state/` | Observable `store.ts` (takes a `Client`) and persisted UI preferences (`mapPrefs.ts`). |
| `views/` | Shell (host mode `desktop` or `extension`), dialogs, workspace toolbar, detail panel, and 8 content views implementing `ContentView` (`contract.ts`) so filtering and selection never rebuild the DOM. |

## Security boundaries

- **IPC:** Only the 8 commands in `src-tauri/build.rs` and `capabilities/default.json` are exposed. The PAT stays in the OS keyring and never crosses IPC; the page receives only `has_token: bool`.
- **Read-only HTTP:** Every request passes through a single allowlist (`infra/azure_devops/http.rs`): `GET` and `OPTIONS` under the collection, `POST` only to WIQL and `workitemsbatch`. TLS is always verified (OS trust store + optional PEM). See [SECURITY.md](../SECURITY.md).

## Process discovery

Work item types, states, fields and links are never hard-coded. Discovery runs on demand (`detect_profile`) and walks a fallback chain; `refresh` always uses the saved profile and never re-detects.

```mermaid
%%{init: {
  "theme": "base",
  "flowchart": { "curve": "basis", "nodeSpacing": 24, "rankSpacing": 36, "padding": 14 },
  "themeVariables": {
    "fontFamily": "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
    "fontSize": "13px",
    "edgeLabelBackground": "#ffffff",
    "lineColor": "#475569"
  }
}}%%
flowchart LR
  classDef start fill:#F1F5F9,stroke:#475569,stroke-width:1.5px,color:#0F172A,rx:20,ry:20
  classDef s1 fill:#EFF6FF,stroke:#2563EB,stroke-width:1.5px,color:#1E3A8A,rx:8,ry:8
  classDef s2 fill:#EEF2FF,stroke:#4F46E5,stroke-width:1.5px,color:#312E81,rx:8,ry:8
  classDef s3 fill:#FFF7ED,stroke:#EA580C,stroke-width:1.5px,color:#7C2D12,rx:8,ry:8
  classDef s4 fill:#FEF3C7,stroke:#D97706,stroke-width:1.5px,color:#78350F,rx:8,ry:8
  classDef finish fill:#ECFDF5,stroke:#059669,stroke-width:1.5px,color:#065F46,rx:8,ry:8

  Trigger(["<b>detect_profile</b><br/>(on demand)"]):::start

  subgraph Chain["Fallback Chain (each fallback appends a DetectionNote)"]
    direction LR
    B("<b>1. Backlog API</b><br/>Levels &amp; types"):::s1
    C("<b>2. Categories</b><br/>Type categories"):::s2
    I("<b>3. Infer</b><br/>Parent links"):::s3
    P("<b>4. Preset</b><br/>Closest built-in"):::s4
    B -.->|"missing"| C -.->|"missing"| I -.->|"insufficient"| P
  end

  subgraph Out["User Review (never auto-saved)"]
    direction TB
    Review("<b>Detection + Notes</b>"):::finish
    Save("<b>Edit &amp; Save Profile</b><br/>clears stale cache"):::finish
    Review --> Save
  end

  Trigger --> Chain
  Chain --> Review

  style Chain fill:#FAFAFA,stroke:#CBD5E1,stroke-width:1.5px,stroke-dasharray:4 3,color:#334155
  style Out fill:#F0FDF4,stroke:#86EFAC,stroke-width:1.5px,color:#065F46
```
