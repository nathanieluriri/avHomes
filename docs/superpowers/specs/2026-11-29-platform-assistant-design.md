# AV Homes Platform Assistant Design

Date: 2026-11-29

## Intent

Add a signed-in AI assistant that can use the same platform capabilities as the current user. It combines the useful agent/skills patterns from ATS and Traack with A2UI previews and a Traack-style chat dock. The first-class workflow is creating and updating property listings, including multi-image upload, while the underlying action broker can support any authenticated endpoint the user may use.

## Goals

- Every signed-in user can open the assistant. Console roles receive admin capabilities; marketers receive only their existing marketing-app capabilities.
- Agents and skills are versioned, server-owned definitions. Skills load progressively.
- A generic API catalog/read/write tool exposes the user's accessible platform endpoints without bypassing existing authorization.
- All mutations are proposed first and executed only after explicit confirmation.
- A2UI renders validated, host-controlled previews and forms. It includes a multi-image uploader with previews, progress, removal, retry, and limits.
- The UI follows Traack's side-dock structure, transcript, activity, composer, and thread patterns while using AV Homes' existing brand and responsive shell.
- Chat history and pending actions persist in MongoDB.
- Cloudflare Workers AI provides the model through a Workers AI binding; no model API key is added.
- Cloudflare deployment works from a push to `master` or manual GitHub Actions dispatch.

## Non-goals

- No permission escalation, service-account actions, arbitrary URLs, arbitrary code, or direct database access from the model.
- No automatic mutation without confirmation.
- No copying Traack branding, client skill content, or ATS domain code.
- No new test suite or coverage target. Existing checks remain; new work is verified by type checking, builds, and manual smoke checks.
- No native mobile app or cross-platform A2UI renderer.

## Constraints

- Preserve the existing uncommitted Vinext/Cloudflare migration work.
- Use the existing Hono composition root, session middleware, role/domain gate, record-level authorization, validation, CAS, rate limits, and audit trail.
- The model, tool results, skill text, A2UI JSON, and uploaded filenames are untrusted input.
- Assistant prompts and full transcripts must not enter the general operational audit payload.
- Writes must be single-use, user/session-bound, expiring, and idempotent.
- The A2UI catalog is narrow and host-owned. Unknown components and unsafe URLs/content are rejected.
- Keep the existing Next/Vercel verification path working while stabilizing the Cloudflare path.

## Approaches considered

### 1. Cloudflare `AIChatAgent` with Durable Objects

Provides streaming, persistence, and resumable chat out of the box, but introduces a second state/runtime system and a new Durable Object migration into an already-unfinished Cloudflare adapter. It also complicates the existing Hono/session integration.

### 2. Hono assistant package with AI SDK and Workers AI (chosen)

Mounts at `/api/assistant/*` after session middleware, reuses Mongo and the existing API dispatcher, streams through AI SDK, and keeps policy in one server package. Console roles receive admin route capabilities; marketers receive marketing-app route capabilities. It requires explicit transcript persistence and action records, but avoids a second agent runtime and fits the current architecture.

### 3. Port the ATS custom orchestrator

Closest to ATS, but it is non-streaming, has weak permission/confirmation boundaries, and would require rebuilding most safety behavior. Useful as a pattern reference only.

## Architecture

### Server package

Create `packages/assistant` with focused modules:

- `agents.ts`: agent profiles (general, listings, enquiries, content, analytics, marketing).
- `skills.ts`: always-on instructions plus progressive real-estate skills.
- `tools.ts`: `api_catalog`, `platform_read`, `platform_write`, `load_skill`, and `prepare_listing`.
- `policy.ts`: route allow/deny rules, role/domain filtering, payload limits, and write classification.
- `broker.ts`: internal same-origin Hono dispatch using the original session cookie.
- `actions.ts`: pending-action lifecycle and confirmation execution.
- `repo.ts`: user-scoped threads, messages, and actions in MongoDB.
- `surfaces.ts`: deterministic A2UI v1.0 message builders and validation.
- `routes.ts`: authenticated assistant endpoints.
- `index.ts`: package exports and composition helper.

### Agent and skill behavior

- One general agent is the default; specialized agent profiles can be selected explicitly.
- The server selects an agent from the request or message and includes only its instructions and skill catalog.
- `load_skill` returns the full procedure only when needed, mirroring Traack's progressive loading.
- Skills cannot grant permissions or define new endpoints. They only guide tool use.

### Generic endpoint access

- `api_catalog` returns the signed-in user's accessible route templates from the Hono route table as opaque, server-issued route IDs, excluding assistant/auth/public/machine routes and sensitive credential endpoints.
- `platform_read` accepts a route ID, validated path parameters/query, and dispatches the fixed method/path mapped to that ID.
- `platform_write` accepts a route ID, validated path parameters and JSON body, creates a pending action, and returns an A2UI confirmation surface. It never executes the mutation. The model never supplies a raw URL or HTTP method.
- The broker forwards only the original session cookie to the same Hono app. The inner request re-runs session, domain, record-level authorization, validation, CAS, rate limits, and domain audit.
- All non-read methods require confirmation. Unknown/denied routes fail closed.

### Confirmation lifecycle

Pending actions store user ID, session ID, thread ID, agent/skill/tool versions, normalized request hash, summary, expiry, idempotency key, status, and result metadata.

State transitions are atomic:

`proposed -> executing -> succeeded | failed | cancelled | expired`

Confirmation rechecks user/session and current permissions, rejects replay/tampering/expiry, and executes once. Ambiguous write failures are not retried automatically.

### A2UI

Use official `@a2ui/react`, `@a2ui/web_core`, and `@a2ui/markdown-it` with A2UI protocol v1.0.

Client catalog:

- Basic layout/content/input components from the official basic catalog.
- `ActionProposal`: server-generated summary with Confirm/Cancel actions.
- `MediaUploader`: multiple image selection, local previews, per-file progress, remove/retry, upload to the existing media API, and media IDs in the surface data model.
- `ResultCard`: safe status/data preview for tool results.
- `ListingCard`: property summary using known image sources and same-origin links.

The server builds surfaces deterministically from trusted proposal/tool objects. The model does not emit arbitrary A2UI JSON. Incoming action envelopes are schema-validated and mapped to a fixed action handler.

### Listing workflow

1. The model calls `prepare_listing` with known fields and an optional listing ID.
2. The server loads an existing listing when needed and returns an A2UI form with fields, `MediaUploader`, and Review action.
3. The user edits fields and uploads multiple images through the existing media endpoints. Uploads are sequential, image-only, limited to 12 MiB each and 40 gallery URLs, and retain successful uploads after a later failure.
4. Review sends the surface data model to the server.
5. The server validates the listing payload and creates a confirmed composite action: create a draft then patch it for a new listing, or a single CAS-checked PATCH for an existing listing. Updates include the expected revision.
6. Confirmation executes through the broker and returns a result surface. A stale update returns the current listing for an explicit merge/retry; uploads are never repeated automatically.

### Chat UI

Add a portalled assistant dock to the admin shell:

- Desktop: right-side panel, default width 460px, resizable 340–760px, separate header.
- Narrow screens: full-height sheet with safe insets.
- Header: agent selector, thread list/new chat, close.
- Transcript: right-aligned user bubbles, plain assistant content, grouped tool activity, A2UI surfaces.
- Composer: multiline input, slash-skill menu, send/stop, retry, drafts.
- Threads: persisted, user-scoped, grouped by recency.
- Traack spacing and interaction patterns with AV Homes wine/neutral tokens and existing focus treatment.

### Persistence

Add migration `0031` and collections:

- `assistant_threads`
- `assistant_messages`
- `assistant_actions`

Index by user/session/thread/status/updated time. Store only necessary structured data. Do not store raw provider secrets. Outer assistant routes are excluded from operational audit capture; inner domain writes remain audited.

### Model and streaming

- Workers AI model: `@cf/zai-org/glm-4.7-flash`.
- AI SDK `streamText` with multi-step tool calling and a bounded step count.
- AI SDK UI message stream to the React client.
- Server persists the user message before generation and the assistant message on stream completion.
- Per-user rate/cost limits, output limits, timeouts, and cancellation are enforced.

## Cloudflare and CI

- Make `wrangler.jsonc` the single authoritative Cloudflare configuration and remove the conflicting `cloudflare.config.ts`. This keeps the installed Cloudflare Vite plugin v1/Wrangler path coherent instead of mixing it with the newer `cf deploy --prebuilt` path.
- Add a custom Worker entry that wraps the Vinext handler in request-scoped `AsyncLocalStorage`, exposing `env.AI` lazily to the existing Hono singleton without breaking plain Next/Vercel builds.
- Add the Workers AI binding, Node compatibility, production vars, custom domains, assets routing, and preserve existing runtime vars.
- Keep `npm run build:vinext` as the Cloudflare build and `npm run deploy:vinext` as the build-plus-Wrangler deploy command.
- Add `.github/workflows/deploy-cloudflare.yml`:
  - automatic deploy after a successful `Verify` run on `master`;
  - manual `workflow_dispatch`;
  - Node 24, `npm ci`, Cloudflare build, `cloudflare/wrangler-action@v4`;
  - existing `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets.
- Deploy only after build/type/lint/existing-test verification and a Wrangler dry run.

## Verification

- `npm run typecheck`
- `npm run lint`
- Existing `npm test`
- `npm run build`
- `npm run build:vinext`
- `npx wrangler deploy --dry-run`
- Manual authenticated smoke checks: read tool, denied route, confirmed write, multi-image upload, thread reload, mobile dock, and cancellation.
- Deploy to Cloudflare and verify the production health endpoint and assistant endpoint.
