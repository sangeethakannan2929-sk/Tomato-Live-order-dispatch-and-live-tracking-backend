# Local verification results

Performed on Node 24 in a local automated execution environment. Results are observations, not a guarantee of the evaluator's score or a production load benchmark.

## Automated API integration suite

`npm test`: 6 passed, 0 failed.

1. Actor hook, JWT roles/ownership, input validation, 20 parallel identical creates, legal state transitions.
2. Raw-body HMAC, forged/stale signature, amount mismatch and replay rejection.
3. Durable READY queue, 20 simultaneous accept retries, 1-slot capacity reservation/release and cancellation.
4. Offline exclusion, nearest rider, accelerated timeout, late accept rejection and next-rider selection.
5. SSE initial snapshot and update from actual location ping, reduced ETA, grounded support and order isolation.
6. Actual HTTP workload of 100 riders and 300 READY orders: all 300 delivered; 300 accepted offers; no duplicate assignment and no rider over capacity 2.

Production offer duration stays 30 seconds; test 4 uses 300 ms to keep the suite fast.

## Standalone simulator

`npm run simulate -- --base http://127.0.0.1:3313 --orders 200 --riders 100` against a dedicated SQLite file and running Express server:

```json
{
  "orders": 200,
  "riders": 100,
  "assigned": 200,
  "delivered": 200,
  "max_concurrent_orders_per_rider": 2,
  "location_pings": 300,
  "elapsed_seconds": 8.21,
  "double_assignments": 0,
  "capacity_violations": 0
}
```

Travel was intentionally accelerated. This does not measure real traffic or production dispatch SLO.

## Frontend

- `npm run build`: passed, production Vite React bundle generated.
- VS Code development launcher: Vite on 127.0.0.1:5173 and Express on 3000; proxy /healthz returned {"ok":true}.
- Headless Chromium: launched connected demo → customer place & mock pay order → restaurant accepts & marks READY → rider accepts and picks up → customer SSE shows actual PICKED_UP and support returns grounded answer → rider delivers → customer sees Delivered. Passed with no page errors after disabling map animations on unmount/switch.
- The environment could not retrieve external OSM tile images; coordinate markers and straight-line tracking remained visible. Test real map tiles on your laptop.
- The optional live OpenAI model call was not exercised because no API key was configured. The local tool router was tested.
- Dockerfile is provided but Docker was not installed in the verification environment; container deployment, GitHub Actions and public hosting have not been tested. Verify your actual deployment and keep it running until the evaluation ends.
