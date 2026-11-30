# DigiTrans Production Readiness Audit

Date: 30 November 2026  
Baseline commit: `148b2ab`  
Source of truth: `DigiTrans Logistics - Master Product Requirements Document (PRD).md`

## Remediation update

The code-level blockers identified below have now been remediated: database-wide integer Kobo storage and boundaries; distributed atomic rate limiting; rider IndexedDB status outbox with idempotent replay and conflict feedback; offline authenticated app-shell recovery; zone-to-zone pricing matrix and operations API; atomic vendor bulk booking and monthly statements; mandatory, state-gated private photo proof; and a retry-safe signed multichannel notification outbox. Modal focus trapping, Escape handling, focus restoration, and scroll locking were also added.

Current automated evidence after remediation: **101/101 tests pass**, the production client/SSR/prerender build passes, all 39 public pages plus the app shell and 404 render successfully, and migration/RLS preparation passes. Remaining launch gates are external operational evidence: applying the reviewed migrations to staging/production with backup and reconciliation, provider credentials and webhook setup, real Paystack/Resend/notification delivery tests, role/device accessibility testing, load testing, and backup/restore/rollback drills.

## Executive verdict

The repository is a strong production candidate, but it is **not yet eligible for a 100% production-ready declaration**. The automated baseline passes (100 tests, production build, dependency audit, secret-pattern scan), and the principal workspaces, RBAC, RLS, payments, private storage, audit chain, and core delivery workflows exist. Release is blocked by PRD deviations in the monetary unit, rider offline operation, vendor bulk operations, proof alternatives, route/geofence integration, notification channels, and live-environment evidence.

This audit treats a documented UI or route as implemented only when the UI, API authorization, persistence, and response path are connected.

## Evidence collected

| Check | Result |
| --- | --- |
| `npm test` | Pass: 100/100 |
| `npm run build` | Pass: client, SSR, 39 prerendered pages, 404 and app shell |
| `npm audit --omit=dev --audit-level=moderate` | Pass: 0 known vulnerabilities |
| `git diff --check` | Pass |
| Secret-pattern scan | No production credential found; placeholders/test fixtures only |
| PostgreSQL schema preparation | Pass in PGlite tests |
| RLS policy tests | Pass in PGlite tests |
| Live Supabase/Auth/Storage/Paystack/Resend test | Not evidenced in this workspace |
| Live DNS/custom-domain/TLS test | Pass for `https://www.digitransdelivery.com/`: HTTP 200, Vercel, TLS/HSTS and expected security headers |
| Live API health | Pass for `GET /api/health`: `status: ok` |
| Browser accessibility and device matrix | Not yet automated |
| Load, backup/restore, rollback and incident drill | Not yet evidenced |

## PRD traceability summary

| PRD domain | Status | Evidence / discrepancy |
| --- | --- | --- |
| Public website and CMS | Implemented | Required public service, company, contact, FAQ and legal pages; managed banners, FAQs, settings, zones; public asset validation and expiry filtering. |
| Customer application | Substantially implemented | Dashboard, bookings, scheduling, history, tracking, payments, Market Runs, waybills, notifications, saved addresses and support exist. Live geocoding/map routing is absent; fallback is a fixed 3 km estimate when coordinates are missing. |
| Rider onboarding | Implemented | Verified riders can sign in before approval, complete profile/documents/agreement, and remain blocked only from assignments/availability until approved. This resolves the original onboarding deadlock. |
| Rider execution | Partial | Sequential lifecycle, assignment, private photo proof, earnings and withdrawals exist. Offline mutation queue, background sync, GPS capture UI, 120-second accept timer and OTP/signature proof are absent. Photo proof is now mandatory and destination-state gated. |
| Vendor portal | Partial | Verification, single booking, active/history/payment/support and isolation exist. Bulk/multi-drop import, tax invoices, monthly billing and vendor sub-account RBAC are absent. |
| Investor portal | Substantially implemented | Verification, opportunities, applications, risk acceptance, funding, yield separation, maturity and withdrawals exist. Regulatory accreditation remains a business/legal dependency. |
| Operations/admin | Substantially implemented | Permission-filtered queues, manual bookings, approvals, assignments, pricing, website CMS, finance, investments, support, admin invitations and immutable audit chain exist. Waybill “barcode” output is a value/print action, not a generated scannable barcode label. |
| Pricing/routing | Partial | Versioned server pricing, student/vendor rules, snapshots and waybill tiers exist. No mapping-provider distance integration or real zone-to-zone fallback matrix is implemented; a fixed distance fallback is used. |
| Payments/ledger | Partial / release blocker | Signed Paystack webhooks, atomic settlement, refunds, idempotency and rider split tests exist. Application amounts are stored/displayed as whole Naira and converted to Kobo at the Paystack boundary; the PRD mandates Kobo as the database-wide unit. Ledger rows are auditable but are not a balanced debit/credit journal model. |
| Notifications | Partial | In-app and transactional email/outbox exist. SMS, WhatsApp and web push are not implemented. Cron retry latency was reduced from daily to five minutes. |
| Support | Implemented | Scoped tickets, threads, internal notes, related-record authorization and admin queue exist. Credits are not implemented as a dedicated workflow; refunds are available to Finance. |
| Security | Strong, pending live proof | Server sessions, RBAC, RLS, private signed URLs, signature validation, upload magic-byte checks, CORS, CSP, security headers, rate limits and audit integrity exist. In-memory rate limiting is per function instance and does not provide a distributed production guarantee. |
| Reliability/performance | Partial | PWA shell, offline public fallback, skeleton/loading states and responsive UI exist. Authenticated rider writes are not queued offline. Database response SLO and scale behavior have not been load-tested. |

## Release-blocking discrepancies

### P0 — financial representation differs from the PRD

Pricing, delivery fees, investments, earnings, withdrawals and ledger entries are treated as whole Naira values in application code and UI. Paystack conversion correctly multiplies provider values at the boundary, but this does not satisfy the PRD's database-wide integer Kobo standard. A production migration requires an approved cutover decision, conversion migration, dual-read verification, reconciliation report, and rollback plan. It must not be silently changed against live financial data.

### P0 — no live end-to-end release evidence

The local suite cannot prove real Supabase RLS/Auth/Storage, Resend delivery, Paystack test-mode callbacks/webhooks, Vercel cron authorization, custom-domain cookies, DNS, backups, restore, monitoring or rollback. Production approval requires an isolated staging environment and named role accounts for every acceptance test in PRD section 22.

### P1 — rider low-bandwidth requirement is incomplete

The service worker intentionally excludes authenticated routes and API requests. This protects private data, but there is no encrypted/local queued mutation design for rider status updates. Implement an idempotency-keyed IndexedDB outbox, ordered replay, visible pending/failed states, conflict handling, and server idempotency before claiming offline support.

### P1 — route and coverage engine is incomplete

The pricing service uses haversine coordinates when supplied and otherwise assumes 3 km. It does not call a mapping API and does not look up a zone-to-zone matrix. Address strings can therefore receive an authoritative-looking estimate without authoritative route evidence.

### P1 — vendor contract scope is incomplete

The PRD requires bulk and multi-drop requests, custom contract rates, downloadable tax invoices, monthly billing and vendor staff sub-accounts. Only the single-delivery and basic account workflow is present.

### P1 — operational controls need expansion

Bank account ownership is not provider-verified, SMS/WhatsApp/push channels are absent, and public/API rate limits are process-local. These require provider credentials and/or an approved distributed store.

## Security findings and remediations

1. **Fixed in this audit:** JSON proof submission accepted a caller-supplied `photoPath`. It now fails closed; proof must use the authenticated upload route with MIME/signature validation and owner-scoped private storage.
2. **Fixed in this audit:** proof uploads were accepted at any assignment stage. They are now allowed only near the destination.
3. **Fixed in this audit:** rider UI described photo proof as optional. A recipient photo is now required, satisfying one PRD proof method until OTP/signature is implemented.
4. **Open:** rate limiting is in memory and can be bypassed across cold starts/instances. Use a distributed atomic limiter for authentication, contact and tracking routes.
5. **Open:** add automated DAST against staging, including object-level authorization, upload polyglots, webhook replay, session fixation, CSRF/origin behavior and permission revocation.
6. **Open:** verify log drains, alerting, secret rotation, least-privilege database credentials and Supabase PITR/backup restore.

## UX and accessibility findings

- The rider onboarding flow now correctly separates email verification from operational approval and gives an explicit completion checklist.
- Workspace navigation is permission-derived and invalid pages redirect to an allowed page.
- Loading, empty, error and success states are broadly present.
- Missing production evidence: keyboard-only walkthrough, focus trapping/return for every modal, screen-reader labels, 200% zoom, reduced motion, contrast verification, touch target sampling and real low-bandwidth/device tests.
- Vendor bulk operations and rider offline conflicts require dedicated UX rather than hidden background behavior.

## Required launch gates

1. Approve the Kobo migration strategy and reconcile a staging copy to zero variance.
2. Complete the missing rider offline, route/zone and vendor bulk workflows or formally move them out of Phase One through the PRD change-control process.
3. Configure an isolated staging Supabase/Vercel deployment and execute every PRD section 22 test with retained evidence.
4. Run Paystack test-mode success/failure/replay/refund cases and Resend delivery/domain checks.
5. Validate all eleven roles in real browsers and mobile viewports, including accessibility.
6. Run load/SLO, backup restore and rollback drills; configure alerts and ownership.
7. Obtain business approval for pricing, zones, legal policies, rider agreement, investment disclosures and provider credentials.

Until these gates pass, the accurate release label is **production candidate with known release blockers**, not 100% production ready.
