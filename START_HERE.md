# Start here — Tomato on your Windows laptop

This project is a runnable backend and connected React frontend. It uses Node 24 and PostgreSQL. Docker Compose can start an isolated local PostgreSQL instance; Redis is not required.

## 1. Extract and open the project

1. Extract the ZIP using Windows **Extract All**.
2. Open VS Code.
3. Click **File → Open Folder**, and select the extracted `tomato-delivery` folder (the one containing `package.json`).
4. Open **Terminal → New Terminal**. Use PowerShell or Command Prompt.

Run:

```powershell
node -v
npm -v
git --version
```

Node must be version **24 or newer**. If PowerShell says npm.ps1 cannot be loaded, use the Command Prompt terminal profile or use `npm.cmd` instead of `npm`. Do not disable system-wide security settings.

## 2. Set up and start

In PowerShell:

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm ci
docker compose up -d database
npm run dev
```

Before starting, replace the local placeholders in `.env`: set `POSTGRES_PASSWORD` and the matching `DATABASE_URL` password, plus a unique `JWT_SECRET`, `WEBHOOK_SECRET`, and `ADMIN_PASSWORD`. Keep `.env` ignored and never commit it. The sample values are not production credentials.

In Command Prompt, create `.env` from `.env.example` only if you do not already have one. Set `DATABASE_URL` in the ignored `.env`; do not commit it.

Keep that terminal open. The terminal should show the backend on port 3000 and Vite on port 5173. Open:

- Frontend: http://127.0.0.1:5173
- Swagger API: http://localhost:3000/docs
- Health check: http://localhost:3000/healthz
- Database readiness: http://localhost:3000/readyz
- OpenAPI JSON: http://localhost:3000/api/openapi.json

If you want to use one server instead, stop dev with Ctrl+C, run `npm run build` then `npm start`, and visit http://localhost:3000.

## 3. Walk through a complete order

1. Click **Launch connected demo**. The real backend creates a customer, restaurant and rider, each with a signed JWT.
2. In the **Customer** workspace, click **Place order**.
3. Click **Pay ₹189 (mock)**. That creates and verifies a signed payment event; no real money is charged.
4. Select **Restaurant** on the sidebar. Click **Accept paid order**, then **Mark food ready**.
5. Select **Rider**. Wait for an actual offer in the dispatch inbox; click **Accept** before 30 seconds. If it expires, allow the worker to retry. Demo rider pings run every five seconds while the demo remains open.
6. Click **Confirm pickup**. Turn on **Simulate moving towards selected delivery**. You can also change coordinates and click **Send location**.
7. Return to **Customer** to view the live map, ETA and status. Try the support question **Where is my order?**.
8. As Rider, click **Confirm delivery**. Return to Customer and verify DELIVERED.
9. Sign out. To view the admin dashboard, use the `ADMIN_EMAIL` and `ADMIN_PASSWORD` you set in the local `.env`. Do not reuse local credentials for a public deployment.

If the demo button is disabled by server config, set `ENABLE_DEMO=true` in the local `.env` and restart. Keep demo, evaluation, and mock-payment features disabled in production.

## 4. Test the backend

Open a second VS Code terminal (you may leave the server running).

```powershell
npm test
```

The automated tests use separate in-process PostgreSQL databases (PGlite). They do not read `.env`, connect to Neon, or alter your demo database.

To run the simulator on your running local server:

```powershell
npm run simulate
```

Run a larger case:

```powershell
npm run simulate -- --orders 300 --riders 100
```

The simulator creates real actors, posts locations, creates orders, signs payment events, marks food ready, polls rider offers, accepts, and progresses orders to delivered. Its trips are accelerated so it can complete in seconds. Use a separate PostgreSQL database URL for simulator runs if other riders may compete; changing the URL does not delete the existing database.

## 5. Push to your own GitHub account

First, review the code and project rules. The competition says you built and understand the project, so make sure its AI assistance rules permit using this code, and honestly describe your contribution.

Create a **new public empty repository** in your GitHub account after the brief unlocks, for example `tomato-delivery`. Do not initialize it with another README.

In the project terminal:

```powershell
git init
git add .
git status
git commit -m "Build Tomato delivery dispatch platform"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/tomato-delivery.git
git push -u origin main
```

Replace YOUR_USERNAME with your actual GitHub username. GitHub may request sign-in. Check `git status` before committing: **.env, database and node_modules must not be in your commit**. The included .gitignore excludes them.

## 6. Deploy

After reviewing and approving the changes, follow the production deployment steps in [README.md](README.md) for Render Free, Neon Free, and Vercel Free. Render Free sleeps during inactivity: queued work remains durable in PostgreSQL but runs again only after the backend wakes; SSE clients may need to reconnect. Do not put database URLs or credentials in source control.

No public repo or live deployment has been created for you. Before submitting, verify the public URL, /docs, /healthz, evaluator actor hook, signed webhook, all status transitions, and SSE tracking. Check that the host will stay running through Jan 31.

## If anything fails

Send me the full terminal error (remove real secrets), the command you ran, and your Node version. Common issues:

- `node` not recognized: restart VS Code after installing Node.
- Node <24: install the Node 24 LTS version.
- `EADDRINUSE`: port 3000 already has a process; stop the previous server.
- JWT_SECRET missing: copy `.env.example` to `.env`, replace its placeholders, and keep it untracked.
- `npm ci` network error: check internet/proxy and retry.
- Map tiles not loading: the Leaflet tiles require access to OpenStreetMap; the API tracking data remains functional.
- No offer: ensure rider is sending recent pings and is within 8 km of the kitchen; check Rider tab and /docs.
- Vite frontend can't reach API: ensure dev backend starts on 3000 (the Vite proxy targets that port).
