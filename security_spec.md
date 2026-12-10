# Security Specification & Payload-First TDD

## 1. Data Invariants
1. **Strict Ownership**: Every document in `stores`, `products`, `listings`, `bulkJobs`, and `activities` MUST have `ownerId == request.auth.uid`. Users can only read, list, create, update, or delete their own records.
2. **PII Isolation**: User profiles in `users/{userId}` can ONLY be read or written by the matching `request.auth.uid` with verified email (`request.auth.token.email_verified == true`).
3. **Zero Secrets in Firestore**: `stores/{storeId}` strictly rejects any shadow/secret fields (`appSecret`, `accessToken`, `refreshToken`, `clientSecret`, `apiKey`, `privateKey`) via `keys().hasOnly(...)`. Secrets reside solely in the backend AES-256-GCM encrypted vault.
4. **Relational Integrity**: On `listings/{listingId}` creation, both the referenced `products/{productId}` and `stores/{storeId}` MUST exist and belong to `request.auth.uid` (verified via `get()`).
5. **Immutability & Temporal Integrity**: `ownerId`, `createdAt`, `productId`, `storeId` (on listings), and `uid` (on users) are immutable after creation. `createdAt` and `updatedAt` must equal `request.time`.
6. **Terminal State Protection**: Once a `bulkJobs/{jobId}` reaches `completed` or `failed`, client updates cannot overwrite its final counters or status.
7. **Path Variable Hardening & Resource Bounds**: All document IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` chars), and all strings and arrays enforce strict `.size()` bounds.

## 2. The "Dirty Dozen" Adversarial Payloads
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
