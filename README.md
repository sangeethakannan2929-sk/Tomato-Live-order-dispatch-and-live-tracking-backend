# Tomato — Intelligent food delivery and dispatch

A full-stack, queue-driven delivery system for the Tomato backend challenge. The API, persisted dispatch queue, database locking, tracking gateway and React workspaces run in one Node process. Orders are assigned outside HTTP requests.

**Start here:** follow [START_HERE.md](START_HERE.md) for a beginner-friendly local walkthrough. Read [ARCHITECTURE.md](ARCHITECTURE.md) for system design and interview discussion.

## Functionality

- Four JWT roles: customers, restaurants, riders and admins.
- Idempotent order placement, legal lifecycle, payment gate and ownership checks.
- SQLite WAL + R-tree spatial index for latest rider locations; 60 second offline cutoff.
- Durable asynchronous dispatch queue; nearest eligible rider; 30 second offer deadline; slot reservation and atomic acceptance.
- Authenticated SSE with live rider position, status, and approximate ETA.
- HMAC-SHA256 raw-body mock payment webhook and unique event ledger.
- Real-data support tools, delay classification, optional OpenAI LLM tool routing and grounded deterministic response.
- Customer, restaurant, rider and admin web workspaces; Leaflet map.
- Integration tests, simulator, Swagger UI, Dockerfile; rate limiting bonus. A capacity-two rider can carry two deliveries, but route optimization and surge-aware assignment are not implemented.

## Local setup (Node.js 24+)

```powershell
Copy-Item .env.example .env
npm ci
npm run dev
```

React dev server: http://127.0.0.1:5173. API and Swagger: http://localhost:3000/docs. Use **Launch connected demo** in the frontend for the role-switching workflow. For command prompt use `copy .env.example .env`; for Linux/macOS use `cp .env.example .env`.

Production-style local build:

```sh
npm run build
npm start
```

Open http://localhost:3000. Both API and frontend are served from one origin. `GET /healthz` is the health probe. The generated build is not checked in; npm build creates it.

Database file: `data/tomato.sqlite`. Keep it with its WAL/SHM files on a writable persistent local volume. Do not commit .env or the data directory.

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
| GET | /healthz | Health probe |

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

Required evaluator secret: `whsec_aiopen_r2_test`. Set `WEBHOOK_SECRET` to that value on the evaluation deployment. Signature verification uses unchanged raw bytes, constant-time comparison, 5 minute timestamp tolerance and integer-cent amount matching. Event ID is unique. Forged/stale signatures return 401, amount mismatch 422, event replay 409; already-paid order rejects another event. State and event ledger change together. Mock UI payment signs and passes through the same verification function. No actual payment collection takes place.

Node signature example (run in project root):
```js
import {createHmac} from 'node:crypto';
const raw = JSON.stringify({id:'evt_001',type:'payment.succeeded',data:{order_id:'YOUR_ORDER_ID',amount:189}});
const t = Math.floor(Date.now()/1000);
const v1 = createHmac('sha256','whsec_aiopen_r2_test').update(t+'.').update(raw).digest('hex');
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
Returns answer, actual status, ETA, delay_reason, delay classification, tools_used, mode and structured tool_results. Without order_id a customer gets their latest active order, or latest completed order if none active. No cross-customer access. Optional OPENAI_API_KEY enables real model function selection (`llm-tool-router`); no key or provider failure uses transparent `local-tool-router`. The three actual tools always execute: get_order_status, get_rider_location, classify_delay. The final answer is generated from those trusted outputs, not free-text model guesses. It must not claim external traffic information. See architecture for delay thresholds.

## Testing and simulator

```sh
npm test
npm run simulate
npm run simulate -- --orders 300 --riders 100
```

Tests use isolated in-memory databases and accelerated expiry for timeout tests; production offer time is 30s. The integration suite covers: exact eval actor structure, role/ownership/validation, 20 parallel identical creates, payment signature and replay, READY outbox, 20 parallel accepts, capacity releases, cancel, nearest rider, offline exclusion, timeout reassignment, SSE ETA changes, support authorization, and 100-rider/300-order HTTP stress test.

Simulator defaults to 200 orders and 100 riders. Run against a dedicated running instance with eval enabled. It posts moving locations, signs real mock webhook events, processes actual HTTP offers, confirms pickup/delivery, and checks unique assignment, max active capacity and final state. Use `--base https://your-host` to test deployment, `--delivery-ms 900` to set accelerated trip interval, `--lat` and `--lng` for another isolated area. Existing online actors may compete; use an isolated test DB. Never run this against a real production service without permission.

## Deploying a public evaluation link

Use one always-on server/container instance with writable persistent disk. This design is intentionally **single-primary SQLite**. It is not suitable for serverless ephemeral storage or independently replicated databases. A provider such as Railway/Render with suitable persistent volume and sufficient uptime can host the Dockerfile; check provider configuration and pricing before selecting it. Do not rely on a service that sleeps longer than offer TTL or drops SSE. Host must remain up through Jan 31.

For Render, the root-level `render.yaml` is a Blueprint for a single paid Docker web service. It selects the smallest always-on compute plan, one instance, a 1 GB persistent disk at `/data`, and `/healthz` as the health check. It generates `JWT_SECRET` and prompts for a private admin email and password. Review the provider's current pricing before creating the Blueprint; this file does not create or deploy any resources by itself.

### Vercel frontend with Railway backend

Vercel can host the static Vite frontend, but not this always-on SQLite/dispatch/SSE backend. The root-level `vercel.json` configures the repository-root Vite build and its `frontend/dist` output. Railway can build the backend from the existing root `Dockerfile`.

1. Deploy the repository to Railway using the root `Dockerfile`. Configure `/healthz` as the health check. Add one persistent volume mounted at `/data`, keep one replica, and use an always-on plan. Set `DB_PATH=/data/tomato.sqlite`; provide `JWT_SECRET` (unique random value of at least 32 characters), `WEBHOOK_SECRET`, `ENABLE_EVAL=true`, `ENABLE_DEMO=true` if the public demo is needed, `ENABLE_MOCK_PAYMENTS=true`, and `DISPATCH_RADIUS_KM=8`. Railway supplies `PORT`.
2. Generate a Railway public HTTPS domain. In the Vercel project, set the Root Directory to the repository root, Framework Preset to Vite, Install Command to `npm ci`, Build Command to `npm run build`, and Output Directory to `frontend/dist`.
3. Set the Vercel build environment variable `VITE_API_BASE_URL` to the Railway origin only, e.g. `https://your-service.up.railway.app` (no trailing slash and no `/api`). Vite embeds this value at build time; redeploy the frontend after changing it.
4. On Railway, set `CORS_ORIGINS` to the exact Vercel production origin, e.g. `https://your-project.vercel.app`. Add each preview origin explicitly if previews need API access; do not use `*`. For a custom frontend domain, include its exact HTTPS origin too.
5. Redeploy the Railway backend after setting variables, then rebuild/redeploy Vercel. Verify `/healthz`, `/docs`, demo/login, and live tracking. Keep the backend at one instance because the database and dispatch worker are single-primary.

For local development, leave `VITE_API_BASE_URL` unset or empty; the Vite dev server proxies `/api`, `/docs`, and `/healthz` to `http://127.0.0.1:3000`. To run Vite against a separately hosted backend, set `VITE_API_BASE_URL` to its origin and configure that backend's `CORS_ORIGINS` with the exact local frontend origin.

1. Push the project to a public GitHub repository (do not commit `.env`). Instructions in START_HERE.md.
2. In Render, create a Blueprint from that repository and review the plan and disk charges before confirming. Enter a unique admin email and a strong private password when prompted.
3. Keep the Render service at one instance and retain the persistent disk mounted at `/data`; `DB_PATH=/data/tomato.sqlite` is set in the Blueprint.
4. For another host, choose a Dockerfile-based service and configure these environment variables:

| Variable | Evaluation deployment |
|---|---|
| PORT | Hosting service's assigned port (default 3000) |
| DB_PATH | /data/tomato.sqlite |
| JWT_SECRET | Unique random 32+ character secret, never commit |
| WEBHOOK_SECRET | whsec_aiopen_r2_test (required by company) |
| ENABLE_EVAL | true (company automated test hook) |
| ENABLE_DEMO | true if demo needs to be public, otherwise false |
| ENABLE_MOCK_PAYMENTS | true for demonstration |
| DISPATCH_RADIUS_KM | 8 |
| ADMIN_EMAIL | Your unique admin email |
| ADMIN_PASSWORD | Strong private password, 12+ chars (not local example) |
| OPENAI_API_KEY | Your private API key, optional but required to demonstrate actual LLM routing |
| OPENAI_MODEL | gpt-4.1-mini or a tool-capable model available to you |

Generate a JWT secret locally with `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`.
5. Set health probe to /healthz and generate HTTPS public domain. Configure any reverse proxy to avoid SSE buffering/timeouts.
6. Verify the frontend, Swagger (/docs), actor hook, signed payment and streaming endpoint. Run simulator against deployment on a dedicated test database or fresh instance; check uptime. Keep the evaluation hook enabled for graders. In a non-evaluation production deployment disable eval/demo/mock endpoints and rotate the intentionally public test webhook secret.

Optional Docker local:
```sh
docker compose up --build
```
Requires Docker and .env. Compose mounts a volume and uses port 3000.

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
    geo.js          R-tree, Haversine and capacity query
    dispatch.js     durable job polling, offers, accept
    tracking.js     SSE and ETA
    payments.js     HMAC verification, ledger
    support.js      tool routing and delay classification
    eval.js         test and demo actor provisioning
    openapi.js      contract documentation
  frontend/src/     React workspaces and map
  scripts/          simulator and dev command
  tests/            integration tests
  Dockerfile
  docker-compose.yml
  START_HERE.md
  ARCHITECTURE.md
```

## Known limitations

Single SQLite primary, no distributed queue or multi-region design. Location history not stored (latest point only). Actual route traffic and dynamic surge/batching optimization not implemented. Offline assigned riders remain assigned instead of risking a double assignment; ops can see the delay and cancel READY orders. No real payment, trusted menu pricing, refund processing, delivery proof, address validation or production onboarding. No real external LLM request tested without a key. The local fallback provides actual grounded tools; it is not an LLM. Rate limits are in-process and reset on restart. Map tiles depend on external OpenStreetMap connectivity. The public evaluation actor endpoint is intentionally gated by environment, not authentication, as required; disable after evaluation.
