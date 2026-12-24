# PostgreSQL migration verification

Verified locally on Node.js 26.15.1. The local automated suite does not load `.env` or `DATABASE_URL`.

## Automated tests

`npm test`: 11 passed, 0 failed. Tests use isolated in-process PostgreSQL databases (PGlite).

- Existing API contract, auth, role checks, validation, idempotency and state transitions.
- Payment HMAC, amount checks and replay protection.
- Authenticated mock-payment route for isolated local/test use.
- Durable READY jobs, rider capacity, concurrent acceptance, nearest-rider selection and expired offers.
- Dispatch worker retries after transient polling and scheduling database failures.
- SSE snapshots, location changes, support authorization and admin overview flows.
- Admin credentials and a committed dispatch job survive application recreation against the same database.
- 100 riders / 300 orders: no double assignment or rider-capacity violations.
- SQLite import preserves records and verifies that the source file remains unchanged; populated targets are rejected.

PGlite validates PostgreSQL SQL and schema in an isolated engine. The user reports successful validation on the isolated Neon `tomato-test` branch: schema migration, admin login before and after restart, admin persistence, actor/order setup, and concurrent rider assignment all passed. Production Neon data was not used.

## Build

- `npm run build`: passed.
- Docker and deployment were not run. No services were deployed.
- The existing project SQLite file was not modified or deleted.
