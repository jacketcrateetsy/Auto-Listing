# Security Specification & Payload-First TDD

## 1. Data Invariants
1. **Strict Ownership**: Every document in `stores`, `products`, `listings`, `bulkJobs`, and `activities` MUST have `ownerId == request.auth.uid`. Users can only read, list, create, update, or delete their own records.
2. **PII Isolation & Strict Email Verification**: User profiles in `users/{userId}` can ONLY be read or written by the matching `request.auth.uid` with a verified email (`request.auth.token.email_verified == true` and non-empty `email`). No sign-in provider (including `google.com`) bypasses `email_verified == true` across Firestore rules, backend middleware, or frontend routing.
3. **Zero Secrets in Firestore**: `stores/{storeId}` strictly rejects any shadow/secret fields (`appSecret`, `accessToken`, `refreshToken`, `clientSecret`, `apiKey`, `privateKey`) via `keys().hasOnly(...)`. Secrets reside solely in the backend AES-256-GCM encrypted vault (`encryptedCredentials/{storeId}`), where `allow list` is `false` and `get` on a missing document (`resource == null`) is permitted only for the verified owner of the parent `stores/{storeId}`.
4. **Relational Integrity**: On `listings/{listingId}` creation, both the referenced `products/{productId}` and `stores/{storeId}` MUST exist and belong to `request.auth.uid` (verified via `get()`).
5. **Immutability & Temporal Integrity**: `ownerId`, `createdAt`, `productId`, `storeId` (on listings), and `uid` (on users) are immutable after creation. `createdAt` and `updatedAt` must equal `request.time`.
6. **Terminal State Protection**: Once a `bulkJobs/{jobId}` reaches `completed` or `failed`, client updates cannot overwrite its final counters or status.
7. **Path Variable Hardening & Resource Bounds**: All document IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` chars), and all strings and arrays enforce strict `.size()` bounds.
8. **Cross-User Media Isolation in AI & Publishing**: Internal `/api/media/:uid/:filename` references are verified via `parseOwnedMediaRef` against the caller's authenticated `uid` on direct download, Gemini AI analysis (`readMediaReferenceForAi` / `validateAnalyzeProductBody`), and marketplace publishing; uploaded bytes are checked against magic bytes and capped at 8 MB.
9. **Verified Credential Deletion**: `DELETE /api/stores/:storeId/credentials` propagates provider errors, never logs plaintext secrets, remains idempotent when already absent, and verifies via post-delete read that the ciphertext document no longer exists.
10. **Bounded AI Endpoints & Exact-Origin CORS**: AI routes enforce strict JSON schemas (`<= 6` analyze images, `1..20` bulk enrich items), per-user sliding-window rate limits (`429` + `Retry-After`), per-item timeouts, and a total batch time budget. Cross-origin browser access is restricted to exact origins in `ALLOWED_ORIGINS` (plus `APP_URL`); wildcard `*` is rejected.

## 2. Adversarial Payloads (17 Cases)
1. **Unauthenticated Read/Write**: `request.auth == null` reading `/stores/s1` -> `PERMISSION_DENIED`.
2. **Unverified Email Spoof**: `request.auth.token.email_verified == false` writing `/products/p1` -> `PERMISSION_DENIED`.
3. **Cross-Tenant Ownership Spoof**: User A creating `/products/p1` with `ownerId: "user_B"` -> `PERMISSION_DENIED`.
4. **Shadow Secret Field Injection**: Creating `/stores/s1` with extra key `appSecret: "sk_live_123"` -> `PERMISSION_DENIED`.
5. **Cross-Tenant List Scraping**: User A listing `/listings` without `where('ownerId', '==', uid)` -> `PERMISSION_DENIED`.
6. **Orphaned Listing Creation**: Creating `/listings/l1` pointing to a non-existent or User B's `storeId` -> `PERMISSION_DENIED`.
7. **Client Timestamp Tampering**: Creating `/products/p1` with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time` -> `PERMISSION_DENIED`.
8. **Immutable Owner Reassignment**: Updating `/stores/s1` to change `ownerId` -> `PERMISSION_DENIED`.
9. **ID Poisoning**: Creating `/products/` with 300-character ID or invalid characters (`../admin`) -> `PERMISSION_DENIED`.
10. **Oversized Array / Denial of Wallet**: Creating `/products/p1` with `images` array containing 25 items or `description` > 10,000 chars -> `PERMISSION_DENIED`.
11. **Value Type Poisoning on Update**: Updating `/products/p1` with `price: "free"` (string instead of number) -> `PERMISSION_DENIED`.
12. **PII Cross-User Read**: User A calling `get(/users/user_B)` -> `PERMISSION_DENIED`.
13. **Google Sign-In Provider Bypass**: `sign_in_provider == 'google.com'` with `email_verified == false` reading `/stores/store_1` -> `PERMISSION_DENIED`.
14. **Unverified Store Delete**: `email_verified == false` deleting `/stores/store_1` -> `PERMISSION_DENIED`.
15. **Unverified Credential Delete**: `email_verified == false` deleting `/encryptedCredentials/store_1` -> `PERMISSION_DENIED`.
16. **Cross-User Missing Credential Oracle**: User A calling `get(/encryptedCredentials/store_owned_by_b)` when the doc does not exist -> `PERMISSION_DENIED`.
17. **Owner Missing Credential Lookup**: Verified User A calling `get(/encryptedCredentials/store_owned_by_a)` for their own existing store when no credential doc exists yet -> `ALLOWED_OR_NOT_FOUND`.
