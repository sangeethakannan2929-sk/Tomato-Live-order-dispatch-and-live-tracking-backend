# Tomato system architecture

## Overview

```mermaid
flowchart TD
  C[Customer / Restaurant / Rider / Admin] --> A[Express REST / JWT / Zod]
  A --> O[Order state machine]
  A --> P[Signed payment webhook]
  A --> G[Location ingestion]
  A --> S[Support tools]
  O --> D[(PostgreSQL)]
  P --> D
  G --> R[(Indexed rider coordinates)]
  R --> D
  O --> J[(Durable jobs table)]
  J --> W[Async dispatch worker]
  W --> R
  W --> D
  A --> T[SSE tracking gateway]
  T --> D
  T --> C
  S --> D
  S --> L[Optional LLM tool selector]
```

A modular monolith was chosen for a five-day challenge and beginner-friendly local startup. PostgreSQL stores business state and the durable dispatch queue; `DATABASE_URL` is supplied by the deployment environment. The worker schedules itself from persisted job deadlines and wakes when a READY transition commits, rather than continuously polling an idle database. All modules are independently understandable. One deployable includes the API, worker, SSE gateway and built React frontend.

## Data model

- actors: UUID, role, name, optional email/password hash, seed coordinates.
- riders: stable integer ID, actor ID, capacity, latest latitude/longitude, last seen. A compound coordinate index narrows bounding-box candidates; exact radius and ordering use the existing Haversine calculation.
- orders: customer/restaurant/rider IDs, state, total integer cents, payment status, coordinates, timestamps; unique customer + idempotency key; request hash detects misuse.
- jobs: one durable row per READY order with next run timestamp, attempt counter and round start. Indexed run_at.
- offers: order, rider, PENDING/ACCEPTED/EXPIRED/CANCELLED, created/expiry timestamps; partial unique indexes on pending and accepted offer per order. Indexed rider ID + status + expiry.
- payment_events: unique provider event ID, amount, order, timestamp.
- order_events: audit records of lifecycle, offers, payment, assignment.

PostgreSQL enforces foreign keys, checks, unique idempotency keys and partial unique offer indexes. Database operations are asynchronous. Transactions use a checked-out connection and row locks; no external network calls run inside a transaction. Schema changes are applied through a versioned migration with a transaction-scoped advisory lock.

## State-machine and payment

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: PAID and restaurant
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  READY --> CANCELLED: restaurant/admin
```

Idempotency check, payload hash match, and unique key insertion happen in one transaction. Payment webhook verifies HMAC against timestamp + raw bytes before parsing business fields; ledger insert and payment-state update commit together. Replays return 409. No payment service runs inside order acceptance.

## Dispatch under concurrency

1. On READY, update order status and insert the job in the SAME transaction. An HTTP crash after commit cannot lose the job. The HTTP response contains the updated order but performs no rider search.
2. The worker wakes for committed READY jobs and selects due rows (up to 100 at a time). It locks the order before the job, ignores assigned/cancelled work, expires an offer when its deadline passes, and reschedules an unexpired offer for its exact expiry. With no queued work it performs no periodic database reads, allowing Neon compute to scale to zero.
3. An indexed latitude/longitude bounding query excludes riders silent for >=60 seconds; exact Haversine distance filters candidates and sorts nearest first. Available slots are capacity minus accepted active orders and unexpired pending offers.
4. A pending offer reserves one slot. Worker creates one pending offer and sets next run timestamp to now + 30 seconds. A partial unique index independently prohibits multiple pending offers per order.
5. On accept, lock the order, offer and rider in a consistent order, then validate rider ownership, offer deadline, PENDING status, READY order without rider, rider online, and total reserved + active slots within capacity. Locking the rider serializes capacity checks across different orders. Guarded UPDATE assigns the order only where rider_id is NULL and status READY. Offer becomes ACCEPTED; job is deleted in the same commit. Unique accepted offer index prevents a second acceptance for the order.
6. If accept arrives at/after deadline, return 409 even if the worker has not marked it EXPIRED yet. Worker expires it and tries the nearest other rider; attempted riders are excluded until available candidates in that round are exhausted. After a short pause a new round allows retries. If no capacity is available, keep the job and retry in one second.
7. Pickup does not free capacity. Delivery or cancellation frees it automatically because capacity is computed from current active rows, not a mutable cached counter.

### Why parallel requests cannot double-assign

PostgreSQL row locks serialize workers changing the same order and allocation checks for the same rider, while the guarded assignment update and unique partial indexes provide additional protection. Every read that determines a write is repeated or locked inside the transaction. If the successful accept response is lost, repeating that precise offer is safe: the same order/rider is returned, with no second slot allocated. An expired offer cannot resurrect.

Jobs are at-least-once attempts: due jobs survive restart; idempotent checks and state constraints make repeated processing safe. No distributed broker claims are made.

## Rider location writes and scale

A ping replaces only the rider's latest coordinate plus timestamp in one transaction. There is no growing history table or per-location job creation. Online state is computed from last_seen, not a boolean requiring cron. The compound coordinate index narrows bounding-box candidates; Haversine filters exact radius. Capacity queries use indexed rider/status fields. Each 100 riders at 5-second interval produce about 20 updates/sec. 50,000 orders/day averages ~0.58 orders/sec, but peaks and fleet size matter. The stress test measures challenge workload, not a formal production benchmark.

## Live tracking and ETA

SSE clients present Bearer token and receive a snapshot immediately. Each order channel shares a poll at 500 ms; send only if snapshot changes, plus heartbeats. Backpressure threshold disconnects slow clients; token expiry closes the stream. Reconnect gets current state, not missed historical events. The gateway reads the database so cross-process updates using the same primary are visible. The React browser uses fetch streaming to send JWT without placing it in URL.

ETA uses a Haversine distance approximation: air distance × 1.25 road factor / 22 km/h × 60 minutes plus two minute estimated pickup overhead when assigned but not picked up. Before pickup, rider→restaurant→dropoff; after pickup, rider→dropoff. Null when not assigned or stale, zero delivered. No claims of traffic accuracy. Production would integrate route/traffic API and rider speed, background location pub/sub, and use durable event offsets for stream replay.

## Support and operations

Allowed tools: get_order_status, get_rider_location, classify_delay. Every question is scoped to the authorized order. For explicit location questions the server requires status and tracking tools; for delay questions it requires status and delay classification; complete updates require all three. The model still selects each tool call from the offered allowlist, and order identifiers never come from the model. The server rechecks ownership before executing each selected batch, carries provider reasoning metadata into follow-up messages, and supports serial tool calls for models that do not support parallel calls. The final response must exactly echo the available authoritative facts; the customer-facing answer is then rendered as concise, deterministic text from those verified results rather than free-text model claims. Pending-payment and delivered states have explicit answer handling. Provider HTTP failures log only the request phase and status. If the key is absent or a provider/protocol/summary check fails, the response keeps the `local-tool-router` mode, sets `fallback_mode` to `deterministic`, and identifies the `fallback_reason`.

Delay categories and thresholds are deliberately simple ops heuristics (not promised delivery SLAs):
- PAYMENT_PENDING after 5 minutes;
- RESTAURANT_ACCEPTANCE_PENDING after 5 minutes since payment;
- PREPARING after 20 minutes from acceptance;
- AWAITING_RIDER / OFFER_PENDING / OFFER_EXPIRED after 2 minutes READY;
- RIDER_OFFLINE after 60 seconds silent on an assigned order;
- AWAITING_PICKUP after 10 minutes from assignment;
- IN_TRANSIT after 45 minutes since pickup;
- DELIVERED/CANCELLED terminal, no active delay.
The UI and answer use the verified current status; cannot infer specific external traffic or shortage from absence of an assignment alone.

## Deployment and trade-offs

One Render Free web service can use an external Neon PostgreSQL database for state that survives Render filesystem loss. `/healthz` checks only process liveness so frequent provider probes do not wake a scaled-to-zero database; `/readyz` checks database connectivity. Render may sleep the process: persisted jobs resume when the service wakes, but dispatch pauses while asleep and SSE clients must reconnect. Keep one backend instance for a single dispatch worker. The Free database plan has provider limits; this deployment does not promise always-on dispatch or uninterrupted streams. A production system requires high availability, backups, observability, trusted pricing, real identity/onboarding, privacy, event retention, refund handling, distributed rate limits and scalable geo/push infrastructure.

The public eval actor hook and demo/mock-payment routes are disabled in the production Render configuration. Enable them only in an isolated evaluation environment. Each hosted environment must use private, distinct JWT and webhook secrets; payment checkout and real money collection are not implemented. Passwords are hashed with scrypt and a per-user salt; requests have input bounds and role/ownership checks, with in-process rate limits.

## Walkthrough questions to practice

1. **What stops two riders accepting one order?** Lock the order and rider, recheck unassigned state, conditional update and unique accepted-offer index in the same commit.
2. **What if acceptance comes at 30 seconds?** Check server clock inside transaction with expires_at <= now; return 409 even before worker cleanup, retry another eligible rider.
3. **How do you protect rider capacity?** Reserve pending offers + count active assignments in indexed SQL within the write transaction. Delivery/cancel remove active slots automatically.
4. **Why not call dispatch from the READY HTTP request?** Durable outbox job is committed with order state; worker polls independently, allowing HTTP to return quickly and work to survive process failure.
5. **How do pings scale?** Replace the latest point per rider and use indexed coordinate bounds plus Haversine filtering; no location history is inserted every 5s.
6. **How are payments secured?** Original raw-body HMAC, timestamp tolerance, constant-time compare, correct amount, unique event ledger and transaction. Payment acceptance gate checks verified PAID.
7. **Why does AI not hallucinate?** The model can choose tool names only. Authorized server queries retrieve real data and final answer is rendered from tool results.
8. **What would you improve next?** Route-aware batching, surge-aware fleet allocation, real road ETA, geospatial indexing, monitoring and production security controls.
