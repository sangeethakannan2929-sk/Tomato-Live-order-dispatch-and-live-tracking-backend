# Tomato — Intelligent food delivery and dispatch

A full-stack, queue-driven delivery system for the Tomato backend challenge. The API, persisted dispatch queue, database locking, tracking gateway and React workspaces run in one Node process. Orders are assigned outside HTTP requests.

**Start here:** follow [START_HERE.md](START_HERE.md) for a beginner-friendly local walkthrough. Read [ARCHITECTURE.md](ARCHITECTURE.md) for system design and interview discussion.

## Functionality

- Four JWT roles: customers, restaurants, riders and admins.
- Idempotent order placement, legal lifecycle, payment gate and ownership checks.
- PostgreSQL-backed durable data and dispatch queue; indexed coordinate filtering and a 60 second offline cutoff.
- Durable asynchronous dispatch queue; nearest eligible rider; 30 second offer deadline; slot reservation and atomic acceptance.
- Authenticated SSE with live rider position, status, and approximate ETA.
- HMAC-SHA256 raw-body mock payment webhook and unique event ledger.
- Real-data support tools, delay classification, configurable OpenAI-compatible tool calling and grounded deterministic fallback.
- Customer, restaurant, rider and admin web workspaces; Leaflet map.
- Integration tests, simulator, Swagger UI, Dockerfile; rate limiting bonus. A capacity-two rider can carry two deliveries, but route optimization and surge-aware assignment are not implemented.

## Local setup (Node.js 24+)

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm ci
docker compose up -d database
npm run dev
```

If `.env` already exists, keep it and add/update `DATABASE_URL` there rather than overwriting it. Docker is needed for the provided local PostgreSQL service; alternatively point `DATABASE_URL` at a separate local PostgreSQL instance.

The tracked `.env.example` is a local-only template with placeholders. Set its `POSTGRES_PASSWORD` and matching `DATABASE_URL` password before starting Compose; replace the JWT, webhook, and admin-password placeholders too. Never reuse these local values in a hosted environment, and never commit `.env`.

React dev server: http://127.0.0.1:5173. API and Swagger: http://localhost:3000/docs. Use **Launch connected demo** in the frontend for the role-switching workflow. For command prompt use `copy .env.example .env`; for Linux/macOS use `cp .env.example .env`.

Production-style local build:

```sh
npm run build
npm start
```

Open http://localhost:3000. Both API and frontend are served from one origin. `GET /healthz` is a database-independent liveness probe; `GET /readyz` checks PostgreSQL connectivity. Keeping Render's frequent health checks on `/healthz` avoids waking Neon just to probe an idle service. The generated build is not checked in; npm build creates it.

The backend uses PostgreSQL through `DATABASE_URL`. For local development, the Compose PostgreSQL service listens on `127.0.0.1:5432`; the sample URL in `.env.example` is local-only. Configure real connection strings only in ignored `.env` or your host's secret environment settings. Do not commit `.env` or a database dump.

The test suite uses isolated in-process PostgreSQL (PGlite) databases and never reads `.env` or `DATABASE_URL`. To copy an existing SQLite database without deleting or modifying it, set `DATABASE_URL` in the protected process environment for the intended target, then run `npm run migrate:sqlite -- .\data\tomato.sqlite`. The one-off importer deliberately does not load `.env`; it refuses a non-empty target.

## Required API contract

All authenticated requests: `Authorization: Bearer <JWT>`. JSON requests: `Content-Type: application/json`. The API returns a consistent error object:

```json
{"error":{"code":"ILLEGAL_TRANSITION","message":"Cannot move from PLACED to READY"}}
```

Validation errors may include `error.details` with field paths. Success order objects contain flat `id`, `status`, `total` (currency units), `payment_status`, `customer_id`, `restaurant_id`, `rider_id`, `pickup`, `dropoff`, timestamps, and items. HTTP 409 is used for state/capacity/idempotency/offer conflicts.

| Method | Endpoint | Authorization / purpose |
|---|---|---|
| POST | /api/eval/actors | Public only with ENABLE_EVAL=true |
| POST | /api/auth/register | Customer registration |
| POST | /api/auth/login | Email/password → JWT |
| GET | /api/me | Actor info |
| GET | /api/restaurants | Authenticated list |
| POST | /api/orders | Customer, Idempotency-Key required |
| GET | /api/orders | Role-scoped list |
| POST | /api/orders/:id/status | Role/owner and legal transition |
| POST | /api/riders/:id/location | Own rider (admin may act) |
| GET | /api/riders/:id/offers | Own rider, live unexpired offers |
| POST | /api/riders/:id/offers/:offerId/accept | Own rider, atomic assignment |
| GET | /api/orders/:id | Related actor or admin |
| GET | /api/orders/:id/track | Related actor or admin; SSE |
| POST | /api/payments/webhook | Signed raw JSON; no JWT |
| POST | /api/support/ask | Authorized order tool calls |
| POST | /api/orders/:id/mock-pay | Own customer; mock flag required |
| GET | /api/admin/overview | Admin |
| POST | /api/admin/actors | Admin provision accounts |
| POST | /api/demo/session | Public only with ENABLE_DEMO=true |
| GET | /docs | Swagger UI |
| GET | /api/openapi.json | OpenAPI 3.0 document |
| GET | /healthz | Process liveness |
| GET | /readyz | PostgreSQL readiness |

### 1. Exact evaluation actor hook
`POST /api/eval/actors`

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":13.0067,"lng":80.2206},"rider_capacity":2}
```

Returns:
```json
{"riders":[{"id":"<uuid>","token":"<jwt>","capacity":2}],"restaurants":[{"id":"<uuid>","token":"<jwt>"}],"customers":[{"id":"<uuid>","token":"<jwt>"}]}
```
Arrays have the requested counts. Riders initially have coordinates near `near` and are online; continue posting locations every 5 seconds to stay online. Restaurants and customers have seeded locations. Tokens valid for 12 hours. Use actor IDs and tokens in all the calls below.

### 2. Place order
`POST /api/orders`, customer JWT, `Idempotency-Key: unique-order-key-001`

```json
{
  "restaurant_id":"<restaurant-id>",
  "items":[{"name":"Rice bowl","quantity":1,"price":189}],
  "total":189,
  "pickup":{"lat":13.0067,"lng":80.2206},
  "dropoff":{"lat":13.0271,"lng":80.2384}
}
```
Coordinates may be omitted when actors have stored locations (such as eval actors). Total may be computed from priced items if omitted. The challenge's mock pricing accepts the supplied total; a real system must calculate prices server-side from a trusted menu catalog. A few common camelCase/flat aliases are normalized (restaurantId, delivery_location, pickup_lat/lng, total_amount, etc.). Use canonical schema above.

Returns 201 with PLACED/PENDING. Repeating same normalized body and key for same customer returns same order ID (200); different body with same key is 409. Keys are scoped to customer.

### 3. Payment webhook
`POST /api/payments/webhook`. The exact required body is:

```json
{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<order-id>","amount":189}}
```

Header:
```text
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

Set `WEBHOOK_SECRET` privately for each environment and configure the payment provider to use the same value. Never use a test fixture secret in a hosted environment. Signature verification uses unchanged raw bytes, constant-time comparison, 5 minute timestamp tolerance and integer-cent amount matching. Event ID is unique. Forged/stale signatures return 401, amount mismatch 422, event replay 409; already-paid order rejects another event. State and event ledger change together. Mock UI payment signs and passes through the same verification function only when `ENABLE_MOCK_PAYMENTS=true`. No actual payment collection or checkout initiation is implemented.

Node signature example (run in project root):
```js
import {createHmac} from 'node:crypto';
const raw = JSON.stringify({id:'evt_001',type:'payment.succeeded',data:{order_id:'YOUR_ORDER_ID',amount:189}});
const t = Math.floor(Date.now()/1000);
const v1 = createHmac('sha256',process.env.WEBHOOK_SECRET).update(t+'.').update(raw).digest('hex');
const res = await fetch('http://localhost:3000/api/payments/webhook', {
  method:'POST', headers:{'Content-Type':'application/json','X-Signature':`t=${t},v1=${v1}`}, body:raw
});
console.log(res.status,await res.json());
```

### 4. Legal transitions
`POST /api/orders/:id/status`, body `{"status":"ACCEPTED"}`.

- PLACED → ACCEPTED: restaurant owning the order (or admin), **only after verified payment**.
- ACCEPTED → READY: its restaurant/admin. Atomically enqueues job; no rider matching in request.
- READY → PICKED_UP: assigned rider/admin; assignment required.
- PICKED_UP → DELIVERED: assigned rider/admin.
- CANCELLED: owning customer can cancel PLACED/ACCEPTED; own restaurant/admin can also cancel READY. Never after pickup. Pending offers cancelled; active slot freed; captured payments retained in mock ledger (refund not simulated).
- Repeating same valid status is safe after role verification. All skips and reverse transitions rejected. A rider acceptance keeps status READY; rider_id shows assignment.

### 5. Rider location and offers
`POST /api/riders/:id/location`, rider JWT:
```json
{"lat":13.008,"lng":80.221}
```
Use `GET /api/riders/:id/offers`, same JWT:
```json
{"offers":[{"offer_id":"<offer-id>","order_id":"<order-id>","expires_at":"2026-12-22T10:00:30.000Z"}]}
```
Accept with `POST /api/riders/:id/offers/:offerId/accept` (empty object or body not required). Returns `{"accepted":true,"offer_id":"...","order_id":"...","order":{...}}`. Expired or unavailable offers return 409. An identical successful accept retry returns the same assignment; order never assigned to another rider.

### 6. SSE tracking
```sh
curl -N -H "Authorization: Bearer CUSTOMER_TOKEN" http://localhost:3000/api/orders/ORDER_ID/track
```

Initial snapshot sent immediately; subsequent changed snapshots within ~0.5s. Default SSE message events (`data: JSON\n\n`) and comment heartbeat every 15s. Browser example uses authenticated fetch streaming rather than query-string tokens. Sample payload:
```json
{"type":"tracking","order_id":"<id>","status":"PICKED_UP","payment_status":"PAID","rider_id":"<id>","rider_location":{"lat":13.01,"lng":80.22,"online":true,"last_seen":"2026-12-22T10:00:00.000Z"},"eta_minutes":8,"eta_seconds":480}
```
Actual snapshot includes pickup/dropoff, server_time, updated_at and location alias. ETA null if no fresh assigned rider; 0 at delivered. The ETA is an approximate distance estimate, not a traffic or road prediction. The browser reconnects on interruption.

### 7. AI support
`POST /api/support/ask`, authorized actor JWT:
```json
{"order_id":"<order-id>","question":"Why is it late?"}
```
Returns a grounded answer, order/payment status, rider location, ETA, delay classification, `tools_used`, `mode`, and structured `tool_results`. Without `order_id`, a customer gets their latest active order, or latest completed order if none is active. Customer ownership is checked before and after the provider request; tool arguments cannot select another order.

An optional OpenAI-compatible Chat Completions provider is configured with `AI_API_KEY`, `AI_BASE_URL` (API root, default `https://api.openai.com/v1`), and `AI_MODEL`. Existing `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL` names remain supported as fallbacks. For “where is my order?” questions the server requires status and tracking tools; for delay questions it requires status and delay tools; complete updates require all three. The model still selects the offered tool calls, and only selected tools execute. Tool-call assistant messages preserve supported reasoning metadata, and the model may select additional tools in subsequent turns; parallel calls are disabled for Groq GPT-OSS models. Final customer answers are concise and rendered from validated server-side results, including explicit pending-payment and delivered responses, so model prose cannot invent order facts. `mode` remains `llm-tool-router` on success and `local-tool-router` when using the deterministic fallback; fallback responses also include `fallback_mode: "deterministic"` and a `fallback_reason`. Provider HTTP error logs contain only the request phase and status, never response bodies or credentials. Provider keys are optional; some providers may charge for API usage. The ETA remains distance-based and must not imply traffic data.

## Testing and simulator

```sh
npm test
npm run simulate
npm run simulate -- --orders 300 --riders 100
```

Tests use isolated in-memory databases and accelerated expiry for timeout tests; production offer time is 30s. The integration suite covers: exact eval actor structure, role/ownership/validation, 20 parallel identical creates, payment signature and replay, READY outbox, 20 parallel accepts, capacity releases, cancel, nearest rider, offline exclusion, timeout reassignment, SSE ETA changes, support authorization, provider-mocked tool-call/follow-up and fallback behavior, and 100-rider/300-order HTTP stress test.

Simulator defaults to 200 orders and 100 riders. Run against a dedicated running instance with eval enabled. It posts moving locations, signs real mock webhook events, processes actual HTTP offers, confirms pickup/delivery, and checks unique assignment, max active capacity and final state. Use `--base https://your-host` to test deployment, `--delivery-ms 900` to set accelerated trip interval, `--lat` and `--lng` for another isolated area. Existing online actors may compete; use an isolated test DB. Never run this against a real production service without permission.

## Production deployment: Render Free, Neon Free, and Vercel Free

The API uses PostgreSQL for durable records and queue state. Keep one Render web-service instance so there is one dispatch worker. The application can run on Render Free with an external Neon PostgreSQL database configured as `DATABASE_URL`; the database is independent of Render's ephemeral filesystem.

Free services are not always-on: Render can sleep the backend, Neon can scale its compute to zero, dispatch pauses while Render sleeps, and SSE clients may need to reconnect. Free plans do not guarantee continuously timely dispatch or uninterrupted tracking.

The Render Blueprint defines one Free Docker service, one instance, `/healthz`, and manual deploys. Database migrations run when the backend starts. `ENABLE_EVAL`, `ENABLE_DEMO`, `ENABLE_DEMO_SANDBOX`, and `ENABLE_MOCK_PAYMENTS` default to false in this production config. Real payments require a separate checkout/provider integration; do not treat the mock route or webhook endpoint as payment collection.

1. **Create the frontend project in Vercel.** Import the approved Git repository and keep the project root at the directory containing `package.json`. `vercel.json` configures the Vite build and `frontend/dist` output, and proxies `/api`, `/sandbox`, `/docs`, `/healthz`, and `/readyz` to the existing Render service. The frontend uses same-origin API paths; remove any old `VITE_API_BASE_URL` variable and redeploy so the rewrites handle requests.
2. **Create a separate Neon production branch/database.** Do not use `tomato-test`. Keep the connection string private and use it only as Render's `DATABASE_URL`. Do not copy test actors or test orders into production. For a SQLite import, take a separate backup and follow the documented one-time importer procedure against an empty production target only after review.
3. **Create the Render service from `render.yaml`.** Set `DATABASE_URL`, `WEBHOOK_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `CORS_ORIGINS` in Render's protected environment settings. Set `CORS_ORIGINS` to the exact Vercel production origin, with no path or trailing slash. Render generates `JWT_SECRET`. Keep one instance and all four production/demo flags false. Use a unique admin password of at least 12 characters; the bootstrap does not change an existing admin password if the environment value later changes.
4. **Deploy the backend manually.** On startup, it applies the PostgreSQL schema migration and seeds the admin only if that email is absent. Verify `/healthz`, `/readyz`, `/docs`, and admin login before exposing the frontend. `/healthz` does not wake Neon; `/readyz` checks database connectivity.
5. **Verify the Vercel proxy.** Confirm the Vercel production build uses the committed rewrite configuration and test login from the Vercel origin. Do not put database, admin, JWT, demo, or webhook secrets in Vercel.
6. **Verify the live integration.** Check login, order lifecycle, tracking reconnects, and CORS from the production Vercel origin. Configure a real payment provider and its webhook before accepting real payments. Add exact preview origins to `CORS_ORIGINS` only if preview deployments need API access; never use `*`.

For local development, the Vite dev server proxies `/api`, `/sandbox`, `/docs`, and `/healthz` to `http://127.0.0.1:3000`.

### Isolated hosted demo sandbox

The connected demo is shared and uses only demo actors. To host it without exposing production records or enabling production mock payments, set `ENABLE_DEMO_SANDBOX=true` on the existing Render service and set `DEMO_DATABASE_URL` to a separate Neon test branch (never the production branch). Use the separately generated `DEMO_JWT_SECRET` and `DEMO_WEBHOOK_SECRET`; do not reuse production secrets. The app rejects a demo URL that identifies the same host and database as `DATABASE_URL`. Keep `ENABLE_DEMO`, `ENABLE_EVAL`, and `ENABLE_MOCK_PAYMENTS` false. The sandbox mounts only under `/sandbox`, disables account registration and evaluation actor creation, rate-limits demo sessions/API use, and simulates payments only against its isolated database. Vercel rewrites `/sandbox` to Render; no demo database URL or secret belongs in Vercel.

All visitors share the sandbox customer, restaurant, rider, and their test orders. Do not enter personal information or use the sandbox for real orders. Mock payment does not charge money. Restaurant acceptance, queued dispatch, rider offers/location, and SSE tracking use the normal API workflow against the test branch. Free Render/Neon services may sleep or throttle; the demo is not continuously available and has no uptime guarantee.

Optional Docker local:
```sh
docker compose up --build
```
Requires Docker and a configured local `.env`. Compose runs the API on port 3000 and stores its PostgreSQL data in a named local volume. The SQLite importer reads an explicitly supplied source file separately; it never changes the source.

**Not published or deployed as part of this source package.** Do not submit links until tested in the real hosting environment.

## Project layout

```text
tomato-delivery/
  server/
    app.js          Express route composition
    index.js        server startup / graceful shutdown
    config.js       environment settings
    db.js           schema, indexes, atomic transactions, audit
    auth.js         JWT, passwords, roles
    http.js         validation, error responses, rate limits
    orders.js       state machine and idempotency
    geo.js          indexed coordinates, Haversine and capacity query
    dispatch.js     durable scheduled jobs, offers, accept
    tracking.js     SSE and ETA
    payments.js     HMAC verification, ledger
    support.js      tool routing and delay classification
    eval.js         test and demo actor provisioning
    openapi.js      contract documentation
  frontend/src/     React workspaces and map
  scripts/          simulator, dev command and read-only SQLite importer
  tests/            isolated PostgreSQL integration and migration tests
  Dockerfile
  docker-compose.yml
  START_HERE.md
  ARCHITECTURE.md
```

## Known limitations

Single PostgreSQL primary, no distributed queue or multi-region design. Location history not stored (latest point only). Actual route traffic and dynamic surge/batching optimization not implemented. Offline assigned riders remain assigned instead of risking a double assignment; ops can see the delay and cancel READY orders. No real payment, trusted menu pricing, refund processing, delivery proof, address validation or production onboarding. No real external LLM request tested without a key. The local fallback provides actual grounded tools; it is not an LLM. Rate limits are in-process and reset on restart. Map tiles depend on external OpenStreetMap connectivity. The public evaluation actor endpoint is intentionally gated by environment, not authentication, as required; disable after evaluation.
