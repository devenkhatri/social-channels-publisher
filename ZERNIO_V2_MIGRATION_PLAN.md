# Zernio API v1 → v2 Migration Plan

Migration plan for moving `social-channels-publisher` from `https://api.zernio.com/v1` to `https://api.zernio.com/v2`, based on the [official migration guide](https://docs.zernio.com/resources/migrations/migrating-from-v1) and verified against Zernio's live `openapi-v2.yaml` spec.

> [!NOTE]
> **No database or API key changes required.** Zernio v2 uses the same API key (`Authorization: Bearer KEY`), team, and resource IDs (renamed from `_id` to `id`). Existing `zernio_accounts`, `zernio_profiles`, `zernio_connections`, and `channel_posts` rows remain valid.

## Timeline & Strategy

- **v1 support:** Bug/security fixes until **March 7, 2027** (no new features since December 7, 2026). After March 7, 2027, v1 stays online with no updates.
- **Approach:** Keep the lightweight raw `fetch` client (no need to add `@zernio/node` for only 7 endpoints). Migrate all calls cleanly to v2 in one focused change, since almost every Zernio call is concentrated in [zernio.ts](file:///Users/devengoratela/Work/social-channels-publisher/src/services/zernio.ts) and [publisher.ts](file:///Users/devengoratela/Work/social-channels-publisher/src/services/publisher.ts).

---

## 1. Endpoint Map (All 7 Calls in This App)

| v1 Route | v2 Route | Notes | Where Used |
|---|---|---|---|
| `GET /v1/profiles` | `GET /v2/profiles` | Cursor pagination (`data`, `pagination.nextCursor`, `pagination.hasMore`) | `testZernioConnection`, `discoverProfiles` |
| `GET /v1/accounts` | `GET /v2/accounts` | Cursor pagination; **must pass `include=metadata,profile`** | `testZernioConnection`, `discoverProfiles` |
| `POST /v1/media/presign` | `POST /v2/media/uploads` | Requires `Idempotency-Key`; returns `{ id, uploadUrl, url, expiresIn }` | `uploadMediaToZernio` |
| *(new step)* | `POST /v2/media/uploads/{uploadId}/complete` | **Required** after `PUT` to `uploadUrl` before using `url` | `uploadMediaToZernio` |
| `POST /v1/posts` | `POST /v2/posts` | Requires `Idempotency-Key`; strict schema (`additionalProperties: false`) | `publishPostToZernio` |
| `GET /v1/posts` | `GET /v2/posts` | Cursor pagination (**`page` rejected with `400 unknown_field`**) | `getZernioQueues`, `syncZernioStatuses` |
| `GET /v1/posts/{postId}` | `GET /v2/posts/{postId}` | Returns `Post` directly at root; `accountId` is a string | `getZernioPost` |
| `DELETE /v1/posts/{postId}` | `DELETE /v2/posts/{postId}` | Same path; typed error body | `deleteZernioQueuedPost` |

---

## 2. Critical Breaking Changes Found

> [!IMPORTANT]
> The items below will cause silent bugs or `400 unknown_field` errors if missed.

### A. Base URL & Error Envelope
- Change default `ZERNIO_BASE_URL` in [zernio.ts](file:///Users/devengoratela/Work/social-channels-publisher/src/services/zernio.ts#L5) from `https://api.zernio.com/v1` to `https://api.zernio.com/v2`.
- Add a shared helper (e.g. `parseZernioError(res, body)`) for v2's unified error object:
  ```ts
  { error: { code, type, message, param, issues, retryable, requestId, docUrl, details } }
  ```
  - Prevents `responseJson?.error` from formatting as `[object Object]` in `publishPostToZernio` and `deleteZernioQueuedPost`.
  - Logs `error.code` and `error.requestId` for debugging.

### B. `GET /v2/profiles` & `GET /v2/accounts`
- Both return `{ data: [...], pagination: { nextCursor, hasMore } }` instead of `{ profiles: [...] }` / `{ accounts: [...] }`.
- Replace single `fetch` calls with a cursor-pagination loop (`limit=100`, follow `pagination.nextCursor` while `pagination.hasMore === true`).
- **Pass `?include=metadata,profile` on `GET /v2/accounts`:**
  - Without `include=metadata`, `acc.metadata?.availableOrganizations`, `acc.metadata?.accountType`, `acc.metadata?.profileData`, and `acc.metadata?.userProfile` are **omitted** — breaking LinkedIn Business Page discovery.
- Read `acc.id` / `p.id` (instead of `_id`).
- `acc.profileId` is now a plain **string ID** (not an object with `_id`); `acc.enabled` is renamed to `isEnabled` (not currently read, keep in mind).

### C. `POST /v2/media/uploads` (replaces `/media/presign`)
- Endpoint: `POST /v2/media/uploads` with header `Idempotency-Key: crypto.randomUUID()`.
- Response shape changed from `{ uploadUrl, publicUrl, key }` → **`{ id, uploadUrl, url, expiresIn }`**.
- **New required step:** After `PUT`ting the file bytes to `uploadUrl`, call:
  ```http
  POST /v2/media/uploads/{id}/complete
  Authorization: Bearer <apiKey>
  ```
  Read the confirmed public URL from that response (`url`) and return `{ publicUrl: completed.url, key: id }` (or `{ url, id }`).
- Optionally pass `size: buffer.length` in the initial JSON body.
- *(Note: For files ≤ 4.48 MB, v2 also supports single-call upload, but keeping the presigned + complete flow handles both small images and large MP4 videos uniformly.)*

### D. `POST /v2/posts`
- `additionalProperties: false` — v2 refuses unknown fields with `400 unknown_field`:
  - **Rename** `platformSpecificData` → **`platformOptions`** on each entry in `platforms`.
  - **Remove** top-level `mediaUrls` (use `mediaItems` only).
  - **Remove** top-level `postType` (not accepted on `POST /v2/posts`).
- Keep `Idempotency-Key` header (already sent).
- **Verified `platformOptions` fields we send:**
  - `youtube`: `title`, `visibility`, `madeForKids`, `categoryId`, `tags` (all valid in `YouTubePlatformOptions`).
  - `linkedin`: `organizationUrn`, `documentTitle` (all valid in `LinkedInPlatformOptions`).
  - `threads` / `twitter`: `threadItems` (see critical change below).
- **Response:** Returns the `Post` object directly at the root with `id` (instead of `_id`), and `warnings` directly on the post.
  - **Fallback for `publishNow` (`202` job):** This app queues posts with `queuedFromProfile` (which returns `201`). If `res.status === 202` is ever received, capture the `Location` header (`/v2/jobs/job_post_{postId}`) and poll `GET /v2/jobs/{jobId}` (or return the post `id` and `status: "publishing"` so sync updates it).

### E. Threads & Twitter/X `threadItems` (Silent Data-Loss Risk)
In [publisher.ts](file:///Users/devengoratela/Work/social-channels-publisher/src/services/publisher.ts#L520-L533), the code currently does:
```ts
// v1: content = root post, threadItems = reply posts only (slice(1))
postContentToSend = stripMarkdown(threadItems[0]);
platformSpecificData.threadItems = threadItems.slice(1).map((item) => ({ content: stripMarkdown(item) }));
```
In **v2** (`ThreadsPlatformOptions.threadItems` and `TwitterPlatformOptions.threadItems`):
> *"The complete thread in order, including the first post as item 0. When set, the top-level content is not published: it is only kept for display and search."*

**Required fix:**
- Send **all** items in `platformOptions.threadItems`, starting with item 0.
- Attach `mediaItems` (e.g., carousel/video/cover) to `threadItems[0].mediaItems` when `threadItems.length > 1`, instead of relying solely on top-level `mediaItems`.
- Keep top-level `content = stripMarkdown(threadItems[0])` for display/search in Zernio.

### F. `GET /v2/posts` & `GET /v2/posts/{postId}`
- **Pagination:** Replace `?limit=100&page=${page}` with `?limit=100&cursor=${cursor}` in `syncZernioStatuses` and `getZernioQueues`. Loop while `data.pagination?.hasMore` is `true` and `data.pagination?.nextCursor` is non-null.
  - Note from spec: With filters, a page may return fewer items than `limit` (or even `0` items) while `hasMore` is still `true` — do **not** stop early on `rawPosts.length === 0`.
- **Response key:** Read `data.data` instead of `data.posts`.
- **Platform entry shape:**
  - `pl.accountId` is now a **string ID** (not an object).
  - Read `pl.username` directly instead of `pl.accountId?.username`.
  - Enrich `displayName` and `profilePicture` in `getZernioQueues` by matching `pl.accountId` against local `schema.zernioConnections` (already available in DB).
  - Read `pl.error?.message` instead of `pl.errorMessage` (`error` is `{ message, category, source } | null` in v2).
  - Pass `include=platformOptions` on `getZernioQueues` if queue views need platform options.
- `GET /v2/posts/{postId}` returns the `Post` object at root (with `id`, `pl.username`, `pl.error`).

### G. `DELETE /v2/posts/{postId}`
- Path and method unchanged (`DELETE /v2/posts/${postId}`).
- No `Idempotency-Key` required per `openapi-v2.yaml`.
- Use typed error parsing (`error.message`, `error.code`). Note `400 invalid_resource_state` is returned if a post is already published (e.g., YouTube videos uploaded up to 15 min before `scheduledFor`).

---

## 3. Files to Change

| File | Changes |
|---|---|
| [src/services/zernio.ts](file:///Users/devengoratela/Work/social-channels-publisher/src/services/zernio.ts) | Switch base URL to `/v2`; add typed error parser & cursor-pagination helper; update `testZernioConnection` & `discoverProfiles` (`include=metadata,profile`, `data`, `id`, string `profileId`); update `uploadMediaToZernio` (`/media/uploads` + `Idempotency-Key` + `/complete`); update `publishPostToZernio` (`platformOptions`, remove `mediaUrls`/`postType`, typed error, `202` handling); update `getZernioQueues`, `getZernioPost`, `syncZernioStatuses` (`cursor` pagination, `data`, `pl.username`, `pl.error?.message`, enrich `displayName`/`profilePicture` from local DB); update `deleteZernioQueuedPost` error parsing |
| [src/services/publisher.ts](file:///Users/devengoratela/Work/social-channels-publisher/src/services/publisher.ts) | Rename `platformSpecificData` → `platformOptions`; fix Threads & Twitter/X `threadItems` to include item 0 (with media on item 0); remove `mediaUrls` and `postType` from `ZernioPublishPayload` sent to Zernio; read `plObj?.username` directly |
| [src/components/queues/QueuesCalendarView.tsx](file:///Users/devengoratela/Work/social-channels-publisher/src/components/queues/QueuesCalendarView.tsx) & [src/app/queues/page.tsx](file:///Users/devengoratela/Work/social-channels-publisher/src/app/queues/page.tsx) | Rename `platformSpecificData` → `platformOptions` on `QueuedPostPlatform` type (if kept) |
| [.env.example](file:///Users/devengoratela/Work/social-channels-publisher/.env.example) | Document optional `ZERNIO_BASE_URL=https://api.zernio.com/v2` |
| [README.md](file:///Users/devengoratela/Work/social-channels-publisher/README.md) | Update `Zernio API v1` label in architecture diagram to `Zernio API v2` |

*(Also check `.env.local` and hosting env vars like Vercel to confirm `ZERNIO_BASE_URL` isn't hardcoded to `/v1`.)*

---

## 4. Verification Plan

1. **Static checks:**
   - `npx tsc --noEmit`
   - `npm run lint`
   - `npm run build`
2. **Live smoke tests (against real Zernio account):**
   - **Settings → Test Connection:** Confirm valid profile & connection counts and channel list.
   - **Settings → Discover / Refresh Profiles:** Confirm all profiles, accounts, avatars/usernames, and LinkedIn Business Page (`availableOrganizations`) rows sync properly.
   - **Queues page:** Confirm scheduled posts load, paginate correctly, and display account `displayName`, `username`, and `profilePicture`.
   - **Sync Statuses:** Confirm `POST /api/zernio/sync` completes with no `400 unknown_field` errors and updates local statuses.
   - **Media Upload & Queue Publish:**
     - Queue a single image/video post (verifies `/media/uploads` → `PUT` → `/complete` → `POST /v2/posts`).
     - Queue a **Threads** multi-post thread (verifies item 0 is **not** dropped).
     - Queue a **YouTube** video (verifies `title`, `visibility`, `madeForKids`, `categoryId`, `tags` in `platformOptions`).
     - Queue a **LinkedIn Business Page** post (verifies `organizationUrn` in `platformOptions`).
   - **Cancel Queued Post:** Delete a queued test post via UI/API (`DELETE /v2/posts/{postId}`).

---

## 5. Out of Scope / Not Needed

- No `@zernio/node` SDK installation.
- No DB schema migrations (internal UUIDs and Zernio IDs are unchanged).
- No webhook signature changes (this app does not receive Zernio webhooks).
- No analytics, ads, inbox, or phone-number route migrations (none are used here).
