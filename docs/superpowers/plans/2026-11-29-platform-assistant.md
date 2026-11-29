# Platform Assistant Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a permission-bound AI assistant for every signed-in AV Homes user, with agents/skills, broad API access through server-issued route IDs, A2UI previews and multi-image listing uploads, persistent chat/actions, Cloudflare deployment, and GitHub Actions CI.

**Architecture:** A new `@avhomes/assistant` workspace mounts at `/api/assistant/*` in the existing Hono app. It streams through Workers AI and AI SDK, persists to MongoDB, dispatches fixed route IDs through the same Hono app with the caller's session, and requires single-use confirmation for writes. A React side dock uses A2UI v1.0 with a narrow host-owned catalog.

**Tech Stack:** Next.js 16/React 19, Hono, MongoDB, AI SDK 7, Cloudflare Workers AI, A2UI 0.16.1, Tailwind 4, Wrangler 4.

**Spec:** `docs/superpowers/specs/2026-11-29-platform-assistant-design.md`

## Global Constraints

- Preserve all existing uncommitted Cloudflare/Vinext work; reconcile it rather than resetting it.
- Do not add new test files or coverage targets. Existing tests remain.
- Every action runs as the signed-in user through existing authorization; no service account or direct model database access.
- All mutations require explicit confirmation and are user/session-bound, expiring, single-use, and idempotent.
- The model receives opaque route IDs, never arbitrary URLs or HTTP methods.
- A2UI is host-controlled, schema-validated, size-bounded, and cannot authorize mutations.
- Assistant prompts/transcripts are excluded from the general operational audit payload; inner domain writes remain audited.
- Use `wrangler.jsonc` as the sole Cloudflare config and keep plain Next/Vercel builds working.

## Review Focus

- A forged/expired/replayed action must not execute twice or under another session.
- A role or partner must not gain access through the assistant that the inner endpoint would deny.
- A stale listing revision must return the current record without overwriting or re-uploading images.
- Malicious/oversized A2UI or model output must fail closed without XSS, unsafe URLs, or client resource exhaustion.
- Cloudflare bindings must be request-scoped and lazy; missing AI configuration must return a controlled 501 rather than breaking Next builds.

---

### Task 1: Make the Cloudflare runtime coherent and expose Workers AI

**Files:**
- Delete: `cloudflare.config.ts`
- Modify: `wrangler.jsonc`
- Create: `worker/index.ts`
- Create: `packages/api/src/worker-env.ts`
- Modify: `packages/api/package.json`
- Modify: `packages/core/src/app-env.ts`
- Modify: `packages/api/src/app.ts:138-155,261-269,364-376`

**Interfaces:**
- Produces `withWorkerBindings(bindings, fn)` and `getWorkerBindings()`.
- Produces `AppDeps.ai?: Ai | (() => Ai | undefined)` and `AppVariables.ai?: Ai`.
- Worker entry preserves Vinext's default export surface and wraps `handler.fetch(request, env, ctx)`.

- [ ] Remove `cloudflare.config.ts` so Vinext selects Wrangler.
- [ ] Point Wrangler `main` at `./worker/index.ts`; add `nodejs_compat`, `ai.binding = "AI"`, and preserve domains/vars/assets.
- [ ] Add the global `AsyncLocalStorage` binding store using `Symbol.for("avhomes.api.worker-bindings")`.
- [ ] Add the custom Worker wrapper and re-export the Vinext handler.
- [ ] Resolve AI lazily in the first Hono middleware and expose it through `c.get("ai")`.
- [ ] Verify `npm run build:vinext` and `npx wrangler deploy --dry-run` succeed.

### Task 2: Add assistant wire contracts and persistence

**Files:**
- Create: `packages/contracts/src/assistant.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/db/src/collections.ts`
- Create: `packages/db/src/migrations/0031_assistant.ts`
- Modify: `packages/db/src/migrations/index.ts`

**Interfaces:**
- Produces `AssistantThread`, `AssistantMessage`, `AssistantAction`, `AssistantCapabilities`, `AssistantAgentSummary`, `AssistantSkillSummary`, `AssistantRoute`, and A2UI data-part types.
- Produces collections `assistantThreads`, `assistantMessages`, `assistantActions`.

- [ ] Define strict user/thread/message/action/capability contracts with bounded strings/arrays and no secret fields.
- [ ] Add Mongo validators and indexes for user/session/thread/status/updated-at access patterns.
- [ ] Register migration `0031` append-only.
- [ ] Verify typecheck and existing migration tests still pass.

### Task 3: Implement route catalog, policy, broker, repository, and action lifecycle

**Files:**
- Create: `packages/assistant/package.json`
- Create: `packages/assistant/src/policy.ts`
- Create: `packages/assistant/src/routes.ts`
- Create: `packages/assistant/src/broker.ts`
- Create: `packages/assistant/src/repo.ts`
- Create: `packages/assistant/src/actions.ts`
- Create: `packages/assistant/src/types.ts`

**Interfaces:**
- `buildRouteCatalog(appRoutes, user): AssistantRoute[]`
- `dispatchRoute(c, route, input, dispatchToApp): Promise<Response>`
- `createPendingAction(...)`, `confirmAction(...)`, `cancelAction(...)`
- `createThread(...)`, `listThreads(...)`, `readThread(...)`, `appendMessages(...)`

- [ ] Generate stable opaque route IDs from fixed Hono method/path templates; filter by role/domain and deny auth, machine, assistant, public, push, and secret-bearing routes.
- [ ] Dispatch only the mapped method/path with validated path params/query/JSON and the original session cookie; strip response `Set-Cookie` and bound response size.
- [ ] Implement atomic action transitions `proposed -> executing -> succeeded | failed | cancelled | expired` with session binding, request hash, expiry, and idempotency key.
- [ ] Implement user-scoped thread/message/action persistence and active-turn claiming.
- [ ] Verify typecheck and a manual broker smoke check against a read-only route.

### Task 4: Implement agents, progressive skills, model tools, and chat streaming

**Files:**
- Create: `packages/assistant/src/agents.ts`
- Create: `packages/assistant/src/skills.ts`
- Create: `packages/assistant/src/tools.ts`
- Create: `packages/assistant/src/chat.ts`
- Create: `packages/assistant/src/http.ts`
- Create: `packages/assistant/src/index.ts`
- Modify: `packages/api/src/app.ts`
- Modify: `packages/audit/src/middleware.ts:53-66`

**Interfaces:**
- `assistantRoutes({ dispatchToApp, appRoutes }): Hono`
- Tools: `api_catalog`, `platform_read`, `platform_write`, `load_skill`, `prepare_listing`.
- `POST /api/assistant/chat` returns an AI SDK UI message stream.

- [ ] Define general/listings/enquiries/content/analytics/marketing agent profiles and progressive real-estate skills.
- [ ] Add `api_catalog`, read, write-proposal, skill-loading, and listing-form tools with strict Zod inputs and bounded outputs.
- [ ] Add authenticated capabilities/thread/chat/action/A2UI-action endpoints with `no-store`, rate limits, and controlled 501 when AI is unavailable.
- [ ] Persist user input before generation and assistant output on stream completion; release stale active turns safely.
- [ ] Mount `/api/assistant/*` after session/role middleware and exclude it from outer operational audit capture.
- [ ] Verify typecheck, lint, and a streamed non-tool chat response through the local Worker.

### Task 5: Build deterministic A2UI surfaces and listing review flow

**Files:**
- Create: `packages/assistant/src/surfaces.ts`
- Create: `packages/assistant/src/listing.ts`

**Interfaces:**
- `actionProposalSurface(action): A2uiMessage[]`
- `listingComposerSurface(draft): A2uiMessage[]`
- `resultSurface(result): A2uiMessage[]`
- `handleA2uiAction(message, dataModel, context)`

- [ ] Define the AV Homes catalog ID and allowlisted component names; validate all outbound messages with A2UI v1.0 schemas.
- [ ] Build action proposal, result, and listing composer surfaces with `sendDataModel: true` where needed.
- [ ] On listing review, validate fields/media URLs and create a composite create-then-patch or CAS PATCH pending action.
- [ ] Handle confirm/cancel/submit-listing actions only through fixed server handlers.
- [ ] Verify generated surfaces load in a minimal client processor without unknown components.

### Task 6: Add the Traack-style assistant dock and persistent thread UI

**Files:**
- Create: `src/components/assistant/AssistantDock.tsx`
- Create: `src/components/assistant/AssistantProvider.tsx`
- Create: `src/components/assistant/ChatHeader.tsx`
- Create: `src/components/assistant/ThreadList.tsx`
- Create: `src/components/assistant/MessageList.tsx`
- Create: `src/components/assistant/Composer.tsx`
- Create: `src/components/assistant/ActivityBlock.tsx`
- Create: `src/components/assistant/assistant.css`
- Modify: `src/components/admin/ConsoleShell.tsx`
- Modify: `src/components/marketer/AppShell.tsx`

**Interfaces:**
- `AssistantProvider` owns open/active-thread/agent state and exposes `openAssistant()`.
- Dock uses AI SDK `useChat` with a thread-aware `DefaultChatTransport`.

- [ ] Add the desktop resizable right dock and narrow-screen sheet with AV Homes tokens and Traack spacing/interaction patterns.
- [ ] Add header agent selector, new chat, thread list, close, and launcher in both console and marketer shells.
- [ ] Add streamed transcript, user bubbles, assistant content, grouped tool activity, stop/retry, slash-skill menu, and draft persistence.
- [ ] Load persisted threads/messages and append A2UI data messages returned by action endpoints.
- [ ] Verify responsive layout, keyboard escape/focus behavior, and thread reload manually.

### Task 7: Implement A2UI rendering and multi-image uploader

**Files:**
- Create: `src/components/assistant/a2ui/catalog.ts`
- Create: `src/components/assistant/a2ui/A2uiRenderer.tsx`
- Create: `src/components/assistant/a2ui/ActionProposal.tsx`
- Create: `src/components/assistant/a2ui/MediaUploader.tsx`
- Create: `src/components/assistant/a2ui/ResultCard.tsx`
- Create: `src/components/assistant/a2ui/ListingCard.tsx`

**Interfaces:**
- `createAssistantProcessor(onAction): MessageProcessor`
- `MediaUploader` binds a string array through `CommonSchemas.DynamicValue`.

- [ ] Register the official basic catalog plus the narrow AV Homes custom catalog; inject theme and sanitized Markdown.
- [ ] Render action proposals, result cards, listing cards, and safe fallbacks for unknown/oversized surfaces.
- [ ] Implement sequential multi-image selection, local previews, 12 MiB/image validation, 40 URL limit, per-file progress, remove/retry, and content-type verification.
- [ ] Upload through `POST /api/admin/images`, retain successful URLs after later failures, and write only returned URLs into the A2UI data model.
- [ ] Verify new-listing and existing-listing flows manually, including a failed upload and a stale revision.

### Task 8: Add Cloudflare deployment CI

**Files:**
- Create: `.github/workflows/deploy-cloudflare.yml`
- Modify: `README.rst`

**Interfaces:**
- Workflow runs on successful `Verify` for `master` and on `workflow_dispatch`.
- Uses existing `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets.

- [ ] Add production deploy workflow with Node 24, `npm ci`, `npm run deploy:vinext`, and Wrangler Action v4.
- [ ] Document required secrets, manual dispatch, and Cloudflare build/deploy commands.
- [ ] Validate workflow YAML and confirm secret names exist without reading values.

### Task 9: Verify, deploy, and push

**Files:**
- Modify: docs as needed for final behavior

- [ ] Run `npm run typecheck`, `npm run lint`, existing `npm test`, `npm run build`, `npm run build:vinext`, and `npx wrangler deploy --dry-run`.
- [ ] Manually smoke test: authenticated chat, read tool, denied route, confirmed write, multi-image upload, stale revision, thread reload, marketer access, mobile dock, and cancellation.
- [ ] Deploy to Cloudflare and verify production health plus assistant capabilities.
- [ ] Review `git diff`, commit the preserved Cloudflare migration and assistant feature, push `master`, and confirm the deploy workflow succeeds.
