# Tomato system architecture

## Overview

```mermaid
flowchart TD
  C[Customer / Restaurant / Rider / Admin] --> A[Express REST / JWT / Zod]
  A --> O[Order state machine]
  A --> P[Signed payment webhook]
  A --> G[Location ingestion]
  A --> S[Support tools]
  O --> D[(SQLite WAL)]
  P --> D
  G --> R[(R-tree spatial index)]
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

A modular monolith was chosen for a five-day challenge and beginner-friendly local startup. Node 24 includes SQLite with R-tree; no infrastructure service is needed. The job queue is durable and the worker runs asynchronously on a polling interval, not inside an order HTTP handler. All modules are independently understandable. One deployable includes the API, worker, SSE gateway and built React frontend.

## Data model

- actors: UUID, role, name, optional email/password hash, seed coordinates.
- riders: stable integer spatial ID, UUID actor ID, capacity, latest position, last seen. R-tree stores one point per rider. 
- orders: customer/restaurant/rider IDs, state, total integer cents, payment status, coordinates, timestamps; unique customer + idempotency key; request hash detects misuse.
- jobs: one durable row per READY order with next run timestamp, attempt counter and round start. Indexed run_at.
- offers: order, rider, PENDING/ACCEPTED/EXPIRED/CANCELLED, created/expiry timestamps; partial unique indexes on pending and accepted offer per order. Indexed rider ID + status + expiry.
- payment_events: unique provider event ID, amount, order, timestamp.
- order_events: audit records of lifecycle, offers, payment, assignment.

SQLite uses WAL, FULL synchronous mode, FK checks and busy timeout. DB transactions are synchronous and short with no network calls. Ordinary reads use indexes.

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

1. On READY, update order status and insert the job in the SAME write transaction. An HTTP crash after commit cannot lose the job. The HTTP response contains the updated order but performs no rider search.
2. Worker selects due jobs (up to 100 each tick; 150ms production interval). Within a BEGIN IMMEDIATE transaction, re-read job and order, ignore already assigned/cancelled work, expire existing offer if its deadline passed. An unexpired offer reschedules the same job for its exact expiry.
3. R-tree searches the 8 km bounding rectangle, excludes riders silent for >=60 seconds, filters exact Haversine distance and sorts nearest first. Available slots are capacity minus accepted active orders and unexpired pending offers.
4. A pending offer reserves one slot. Worker creates one pending offer and sets next run timestamp to now + 30 seconds. A partial unique index independently prohibits multiple pending offers per order.
5. On accept, acquire BEGIN IMMEDIATE, then validate rider ownership, offer deadline, PENDING status, READY order without rider, rider online, and total reserved + active slots within capacity. Guarded UPDATE assigns the order only where rider_id is NULL and status READY. Offer becomes ACCEPTED; job is deleted in same commit. Unique accepted offer index prevents a second acceptance for the order.
6. If accept arrives at/after deadline, return 409 even if the worker has not marked it EXPIRED yet. Worker expires it and tries the nearest other rider; attempted riders are excluded until available candidates in that round are exhausted. After a short pause a new round allows retries. If no capacity is available, keep the job and retry in one second.
7. Pickup does not free capacity. Delivery or cancellation frees it automatically because capacity is computed from current active rows, not a mutable cached counter.

### Why parallel requests cannot double-assign

BEGIN IMMEDIATE obtains a database write lock before reading shared state. Even if two worker processes target the same database, only one writer can reserve/check/commit at a time. The second sees the committed state and returns or picks a different candidate. The guarded assignment update, unique partial offer indexes, and transaction ensure state consistency. Never perform a check outside the transaction followed by a delayed write. If the successful accept response is lost, repeating that precise offer is safe: same order/rider returned, no second slot allocated. An expired offer cannot resurrect.

Jobs are at-least-once attempts: due jobs survive restart; idempotent checks and state constraints make repeated processing safe. No distributed broker claims are made.

## Rider location writes and scale

A ping replaces only the rider's latest coordinate plus timestamp and updates its R-tree entry in one transaction. There is no growing history table, no full-table nearest scan, and no per-location job creation. Online state is computed from last_seen, not a boolean requiring cron. Haversine filters exact radius after spatial bounding lookup. R-tree locates candidates without checking all riders in a city; capacity queries hit indexes. Each 100 riders at 5-second interval produce about 20 updates/sec. 50,000 orders/day averages ~0.58 orders/sec, but peaks and fleet size matter. The stress test measures challenge workload, not a formal production benchmark. SQLite single-writer limits high sustained write loads; use PostgreSQL with per-order/per-rider row locks, Redis GEO/TTL for ephemeral pings, and BullMQ or a transactional PostgreSQL outbox when horizontal scaling is needed.

## Live tracking and ETA

SSE clients present Bearer token and receive a snapshot immediately. Each order channel shares a poll at 500 ms; send only if snapshot changes, plus heartbeats. Backpressure threshold disconnects slow clients; token expiry closes the stream. Reconnect gets current state, not missed historical events. The gateway reads the database so cross-process updates using the same primary are visible. The React browser uses fetch streaming to send JWT without placing it in URL.

ETA uses a Haversine distance approximation: air distance × 1.25 road factor / 22 km/h × 60 minutes plus two minute estimated pickup overhead when assigned but not picked up. Before pickup, rider→restaurant→dropoff; after pickup, rider→dropoff. Null when not assigned or stale, zero delivered. No claims of traffic accuracy. Production would integrate route/traffic API and rider speed, background location pub/sub, and use durable event offsets for stream replay.

## Support and operations

Allowed tools: get_order_status, get_rider_location, classify_delay. Every question is scoped to the authorized order. Optional OpenAI Chat Completions tool calling chooses approved tool names; identifiers never come from the model. The server rechecks ownership after model await, executes all required tools, and constructs factual response from their outputs. If no model key or provider error, use an explicit local tool router (same facts, no model call). This prioritizes evidence-grounded answers over fluent unsupported prose.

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

One persistent container with SQLite volume; one process can host the modules. R-tree, durable queue and transactions fulfill the brief's functional architecture without Redis or PostgreSQL. On-box synchronous I/O is a trade-off: simpler, testable local setup, but single-primary bottleneck. A production system requires high availability, backups, observability, trusted pricing, real identity/onboarding, privacy, event retention, refund handling, distributed rate limits and scalable geo/push infrastructure.

The exact public eval actor hook and known webhook secret are required for evaluation. They are deliberately unsafe for real payment or production actor creation; gate via flags, use a separate evaluation environment, rotate test secret afterwards. JWT signing secret private; hashed passwords (scrypt + per-user salt). Input bounds and role/ownership enforcement; rate-limit login/demo/webhook and authenticated API per actor; no real money.

## Walkthrough questions to practice

1. **What stops two riders accepting one order?** BEGIN IMMEDIATE, recheck unassigned state, conditional update and unique accepted-offer index in the same commit.
2. **What if acceptance comes at 30 seconds?** Check server clock inside transaction with expires_at <= now; return 409 even before worker cleanup, retry another eligible rider.
3. **How do you protect rider capacity?** Reserve pending offers + count active assignments in indexed SQL within the write transaction. Delivery/cancel remove active slots automatically.
4. **Why not call dispatch from the READY HTTP request?** Durable outbox job is committed with order state; worker polls independently, allowing HTTP to return quickly and work to survive process failure.
5. **How do pings scale?** Replace latest per rider, R-tree indexed radius lookup, WAL; no location history inserted every 5s. SQLite serializes writers; move hot pings to Redis GEO and timestamp TTL as fleet grows.
6. **How are payments secured?** Original raw-body HMAC, timestamp tolerance, constant-time compare, correct amount, unique event ledger and transaction. Payment acceptance gate checks verified PAID.
7. **Why does AI not hallucinate?** The model can choose tool names only. Authorized server queries retrieve real data and final answer is rendered from tool results.
8. **What would you improve next?** Route-aware batching, surge-aware fleet allocation, real road ETA, horizontal scale with PostgreSQL + Redis + durable broker, monitoring, production security controls.
