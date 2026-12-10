# Security Summary

**Reviewed Files**: 36
**Issues Resolved**: 8

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Vulnerable Dependency | `package.json`, `src/components/BulkListingView.tsx` | 12 | `xlsx@0.18.5` had known high-severity prototype pollution and regular expression denial-of-service vulnerabilities. | High | Fixed | Replaced `xlsx` with `read-excel-file/browser` for `.xlsx` imports and a bounded RFC-4180 CSV parser blocking `__proto__`, `constructor`, and `prototype` keys. |
| Missing Auth & Ownership on Media Route | `server.ts`, `src/components/SecureMediaImage.tsx` | 72 | `GET /api/media/:uid/:filename` served uploaded product images publicly without Bearer token verification or `uid` ownership checks. | High | Fixed | Added `requireAuth` and strict `req.user.uid === uid` checks (`403` mismatch, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`), and updated previews via `SecureMediaImage` using Bearer headers. |
| Client-Trusted Store & Product Ownership | `server.ts`, `server/services/firestoreResourceService.ts` | 138 | Adapter and token-refresh routes trusted client-supplied `store.mode`, `store.apiBaseUrl`, `marketplaceType`, and `product.images`, and lacked store ownership verification when no credential document existed. | High | Fixed | Loaded authoritative `stores/{storeId}` config from Firestore on the server using the caller's verified ID token, enforced `ownerId === auth.ownerId`, verified `products/{productId}` ownership on `/publish`, and filtered `product.images` via `filterOwnedMediaRefs`. |
| SSRF & Redirect Bypasses | `server/adapters/ssrfGuard.ts`, `server/adapters/*.ts` | 72 | Outbound `fetch` calls allowed `http://`, IPv4-mapped IPv6 literals, DNS rebinding to private IPs, HTTP redirects, and unvalidated custom header names. | High | Fixed | Enforced `https:` only, rejected embedded credentials, added IPv4-mapped IPv6 and `dns.lookup(..., { all: true })` private-IP checks, set `redirect: 'error'` on adapter `fetch` calls, and allowlisted `customHeaderName` against `^[a-zA-Z0-9-]{1,64}$`. |
| Short-Secret Fingerprint Leak & Weak Key Checks | `server/services/credentialVault.ts` | 94, 236 | `computeFingerprint` exposed the full secret if shorter than 4 characters, `validateMasterKeyConfig` missed repeated/low-entropy keys, and Firestore REST errors reflected raw error bodies. | High | Fixed | Masked short secrets as `••••configured` unless length `>= 12`, added entropy/repetition validation (`isLowEntropySecret`), sanitized Firestore error messages, and verified store ownership before saving credentials. |
| Demo vs Live Mode Separation | `server/adapters/DarazAdapter.ts`, `server/adapters/ShopifyAdapter.ts`, `server/adapters/WooCommerceAdapter.ts`, `server/adapters/CustomMarketplaceAdapter.ts` | 243 | `fetchListingStatus` in Live mode returned hardcoded `'Active'`/`'Published'` mock responses without contacting marketplace APIs, and `DarazAdapter`/`WooCommerceAdapter` fell back to demo catalogs in Live mode. | Medium | Fixed | Made Live mode execute authenticated API status calls (`ok: false, isDemoMock: false` when unconfigured/failed) and raised explicit errors in Live mode instead of falling back to Demo mock data. |
| Unverified-Email Bypass & Verbose Auth Errors | `server/auth/verifyFirebaseToken.ts` | 70 | Backend `requireAuth` accepted tokens without requiring `email_verified === true` and returned raw verification error details. | Medium | Fixed | Enforced `!decoded.email || decoded.email_verified !== true` (`403`) to match Firestore rules and returned generic `401` messages on verification errors. |
| Credential Store Ownership Gap in Rules | `firestore.rules` | 204 | Creating `encryptedCredentials/{storeId}` checked `ownerId == request.auth.uid` on the payload but did not verify existing parent `stores/{storeId}` ownership. | Medium | Fixed | Added parent `stores/{storeId}` ownership check on `encryptedCredentials` creation, moved entity validators into their respective `match` blocks, verified with `@firebase/eslint-plugin-security-rules`, and deployed to Firebase. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Credential Encryption & Secret Isolation | `server/services/credentialVault.ts` | Marketplace secrets are encrypted exclusively server-side using AES-256-GCM with 12-byte random IVs and `${ownerId}:${storeId}` AAD binding; plaintext secrets are never stored in Firestore or returned to browsers. |
| Server-Side Master Key & Secret Manager Separation | `server/services/credentialVault.ts` | `CREDENTIAL_VAULT_MASTER_KEY` is read strictly server-side (`process.env`), required in production (`NODE_ENV=production`), and `GCP_SECRET_MANAGER_ENABLED` defaults to `false` without requiring GCP credentials. |
| Server-Side Gemini AI Calls | `server/services/geminiService.ts` | `GEMINI_API_KEY` is used solely in backend Express routes behind `requireAuth`; zero AI secrets or SDK calls appear in `src/`. |
| Safe React Rendering & Spreadsheet Parsing | `src/components/BulkListingView.tsx`, `src/components/ErrorBoundary.tsx` | React JSX text rendering is used throughout without raw HTML sinks (`dangerouslySetInnerHTML`, `innerHTML`, `eval`); CSV/XLSX imports reject prototype-pollution keys. |
| Path Confinement on Media Uploads | `server/services/mediaStorage.ts` | Uploaded image paths resolve strictly inside `.server-uploads/<uid>/` with strict regex ID/filename validation and path prefix containment checks. |

## PoC Verification

### 1. Vulnerable `xlsx` Dependency Removal & Safe CSV Prototype-Pollution Guard
#### Summary
| Field | Value |
|---|---|
| Issue Type | Vulnerable Third-Party Dependency & Prototype Pollution in Import Parsing |
| Impact | High |
| Affected File | `package.json`, `src/components/BulkListingView.tsx:110` |
| Test Scenario | `bun audit` dependency scan plus CSV header containing `__proto__`, `constructor`, or `prototype` |

#### How It Was Fixed
Removed `xlsx@0.18.5`, installed `read-excel-file@9.3.25`, and added a `blockedKeys` allowlist check in `rowsToRecordList` with a 5 MB file size limit.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `bun audit` scans all 502 resolved dependencies in `bun.lock` | 0 advisories reported |
| 2 | User uploads a `.csv` file whose header column is `__proto__` or `constructor` | Enters `rowsToRecordList` in `src/components/BulkListingView.tsx:114` |
| 3 | `blockedKeys.has(header)` skips `__proto__`, `constructor`, and `prototype` | **Handled Safely** |

#### Conclusion
**Fix Verified** - The codebase has zero known dependency vulnerabilities and spreadsheet imports cannot mutate object prototypes.

---

### 2. Unauthenticated Media Route & Cross-User Access
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Authentication and Authorization on Media Endpoint |
| Impact | High |
| Affected File | `server.ts:72` |
| Test Scenario | Unauthenticated or forged-token `GET /api/media/testuid/test.jpg` and cross-user `GET /api/media/user_b/img.jpg` |

#### How It Was Fixed
Added `requireAuth` middleware, enforced `req.user!.uid !== uid` rejection (`403`), and updated frontend thumbnails (`SecureMediaImage.tsx`) to fetch images via Bearer Authorization headers into local Blob URLs.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `GET /api/media/testuid/test.jpg` arrives without a valid Firebase ID token | Enters `requireAuth` in `server/auth/verifyFirebaseToken.ts:46` |
| 2 | Missing or forged Bearer token triggers `401` before reaching file lookup | Request rejected (`401`) |
| 3 | For authenticated user A requesting `/api/media/user_b/...`, `server.ts:76` compares `req.user!.uid !== uid` | **Handled Safely (`403 Forbidden`)** |

#### Conclusion
**Fix Verified** - Media files are never served publicly or across tenant boundaries.

---

### 3. Client-Tampered Store Mode/URL & Missing Ownership Checks on Adapters
#### Summary
| Field | Value |
|---|---|
| Issue Type | Insecure Direct Object Reference & Client Trust Tampering |
| Impact | High |
| Affected File | `server.ts:187`, `server/services/firestoreResourceService.ts:24` |
| Test Scenario | User A calls `POST /api/adapters/daraz/publish` with User B's `storeId`/`product.id`, or supplies `store.apiBaseUrl: "https://169.254.169.254/"` and `mode: "live"` |

#### How It Was Fixed
All adapter routes and token-refresh endpoints now ignore client-supplied `mode`, `apiBaseUrl`, and `marketplaceType`, resolving the authoritative `stores/{storeId}` and `products/{productId}` records directly from Firestore with the caller's verified Firebase ID token and filtering `product.images`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload arrives at `/api/adapters/:marketplaceType/publish` (`server.ts:280`) | Enters `requireAuth`, then `getOwnedStoreConfig(auth, store.storeId)` (`server.ts:321`) |
| 2 | Firestore REST lookup (`firestoreResourceService.ts:31`) checks Rules + `ownerId === auth.ownerId`, and `verifyOwnedProduct` checks `products/{product.id}` | Non-owned IDs throw `Forbidden:` (`403`) |
| 3 | Adapter receives authoritative Firestore `apiBaseUrl` and `mode` | **Handled Safely** |

#### Conclusion
**Fix Verified** - Clients cannot spoof marketplace URLs, switch store modes on the fly, or publish against another user's store or product.

---

### 4. Server-Side Request Forgery (SSRF) & Redirect Following
#### Summary
| Field | Value |
|---|---|
| Issue Type | Server-Side Request Forgery & Unsafe Redirects |
| Impact | High |
| Affected File | `server/adapters/ssrfGuard.ts:72`, `server/adapters/*.ts` |
| Test Scenario | Store URL set to `http://api.daraz.pk/rest`, `https://169.254.169.254/latest/meta-data/`, `https://[::ffff:127.0.0.1]/`, or `https://127.0.0.1.nip.io/api` |

#### How It Was Fixed
Restricted URLs to `https:` with no embedded credentials, added complete IPv4-mapped IPv6 hextet inspection and `dns.lookup(..., { all: true })` private-IP rejection (`assertSafeExternalUrl`), and set `redirect: 'error'` on every adapter `fetch` call.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Outbound adapter method calls `await assertSafeExternalUrl(ctx.store.apiBaseUrl)` | Enters `validateExternalApiUrl` (`ssrfGuard.ts:112`) |
| 2 | `https://[::ffff:127.0.0.1]/` is decoded via `parseIpv6Hextets` (`ssrfGuard.ts:32`) and checked by `isPrivateIpv4Bytes`; `127.0.0.1.nip.io` resolves via `dns.lookup` (`ssrfGuard.ts:154`) | Throws blocked private network error |
| 3 | External `fetch` includes `redirect: 'error'` | **Handled Safely** |

#### Conclusion
**Fix Verified** - Neither literal private/IPv6-mapped addresses, DNS-rebound hostnames, nor HTTP 30x redirects can reach internal or cloud metadata endpoints.

---

### 5. Credential Vault Master Key Validation & Short-Secret Fingerprinting
#### Summary
| Field | Value |
|---|---|
| Issue Type | Weak Key Acceptance, Short-Secret Disclosure & Verbose Error Propagation |
| Impact | High |
| Affected File | `server/services/credentialVault.ts:94`, `server/services/credentialVault.ts:236` |
| Test Scenario | Configuring `CREDENTIAL_VAULT_MASTER_KEY="aaaaaaaaaaaaaaaaaaaa"`, omitting it in `NODE_ENV=production`, or saving a 3-char secret |

#### How It Was Fixed
Added `isLowEntropySecret` checks rejecting repeated characters, placeholder strings, and low character-diversity keys; enforced mandatory `CREDENTIAL_VAULT_MASTER_KEY` when `NODE_ENV=production`; masked short secrets (`length < 12`) as `'••••configured'`; and sanitized Firestore error messages.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Server startup or vault call runs `validateMasterKeyConfig()` (`credentialVault.ts:109`) | Weak or missing production keys return `valid: false`, halting startup |
| 2 | `computeFingerprint` (`credentialVault.ts:236`) evaluates a `< 12` char secret | Returns `'••••configured'` with zero plaintext characters |
| 3 | AES-256-GCM encryption binds `${ownerId}:${storeId}` as AAD (`credentialVault.ts:259`) | **Handled Safely** |

#### Conclusion
**Fix Verified** - Weak or missing production master keys fail closed and plaintext secrets of any length cannot leak through fingerprints or error strings.

---

### 6. Strict Separation of Demo Mode and Live Mode
#### Summary
| Field | Value |
|---|---|
| Issue Type | Mock Data Leakage in Live Marketplace Operations |
| Impact | Medium |
| Affected File | `server/adapters/DarazAdapter.ts`, `server/adapters/ShopifyAdapter.ts`, `server/adapters/WooCommerceAdapter.ts`, `server/adapters/CustomMarketplaceAdapter.ts` |
| Test Scenario | Calling `fetchCategories`, `fetchAttributes`, or `fetchListingStatus` with `mode: 'live'` and empty credentials |

#### How It Was Fixed
Removed implicit fallback to demo catalogs in `DarazAdapter` and `WooCommerceAdapter`, and updated `fetchListingStatus` in all four adapters to verify real API endpoints when `mode === 'live'` instead of returning fabricated `'Active'`/`'Published'` states.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Store has `mode: 'live'` (resolved from Firestore) and invokes `fetchCategories` or `fetchListingStatus` | Enters Live branch (never `mode === 'demo'`) |
| 2 | Missing credentials or API failures return explicit Live error (`isDemoMock: false`, `ok: false` / thrown error) | **Handled Safely** |

#### Conclusion
**Fix Verified** - Live Mode never simulates success or silently falls back to Demo mock responses.
