# Concert Seat Booking

A full-stack concert ticket booking service where users can view live seat availability, atomically hold seats for a limited checkout window, release or expire holds automatically, and complete payment with strict double-sell and overcharge prevention.

---

## Design Note: Scaling to 50,000 Seats & 500,000 Users in 10 Minutes

To handle a major on-sale (~833 req/s sustained, with 10x+ burst spikes at T=0 when 500,000 fans arrive simultaneously for 50,000 seats):

- **Virtual Waiting Room & Edge Admission Control**: Put a token-bucket waiting room at the CDN/edge (e.g., Cloudflare Workers + signed queue tokens) to admit users into the booking tier at a controlled rate (e.g., 2,000–5,000 active sessions/min) while serving static assets and cached read-only seat maps from the edge. This protects origin databases from a 500k-connection thundering herd.
- **Read/Write Separation for the 50,000-Seat Map**: Never query the primary transactional database on every page load or poll. Maintain a compact seat-status bitmask/hash per section in **Redis** (or CDN-cached snapshots updated every 500ms–1s via pub/sub) so 99% of read traffic is served from memory/edge without touching the booking database.
- **Atomic Seat Reservation (Redis Lua / Partitioned Postgres)**: Shard seat inventory by `(show_id, section_id)` so hot sections don't contend globally. Claim seats atomically either with a **Redis Lua script** (`SETNX` / `HSET` check-and-lock across all requested seat IDs with a TTL) backed by an outbox event, or **PostgreSQL** `UPDATE seats SET status = 'held', hold_id = $1, hold_expires_at = $2 WHERE id = ANY($3) AND (status = 'available' OR (status = 'held' AND hold_expires_at <= NOW())) RETURNING id`—rejecting the entire hold if `count < requested.length`.
- **Two-Phase Payment & Zero-Overcharge Guarantee**: Never charge a card inside a DB lock, and never capture funds without verified seat ownership. First **authorize** (or hold) the card with an idempotency key, then atomically transition `held -> sold` inside Postgres while verifying `hold_expires_at > NOW()`. Only after the DB commit succeeds do you **capture** the payment (or immediately **void/refund** via an async compensating saga if the hold expired mid-flight).
- **Self-Expiring Holds Without Heavy Sweeps**: Store `hold_expires_at` on the seat/hold record so every claim/checkout query treats expired holds as available immediately at read/write time (zero reliance on cron accuracy). Run a lightweight Redis keyspace-expiry listener or periodic batch sweeper (`LIMIT 1000`) purely to push live availability deltas to connected clients over WebSockets/SSE.
- **Idempotency & Rate Limiting**: Require client-generated `Idempotency-Key` headers on hold and payment endpoints, enforce per-user/IP rate limits and max-seats-per-order caps (e.g., 6 seats), and partition/index seats by `(show_id, status)` so hot-row scans stay O(1) per seat.

---

## Tech Stack

- **Backend**: Node.js (v22+/24+), Express 5, TypeScript, built-in `node:sqlite` (ACID transactions via `BEGIN IMMEDIATE` + WAL mode, zero native compilation dependencies)
- **Real-Time Updates**: Server-Sent Events (`/api/events`) with automatic seat-map synchronization
- **Frontend**: React 19, Vite, TypeScript, Lucide Icons, responsive CSS
- **Tests**: Node.js native test runner (`node --test`) covering concurrency races, hold expiration, idempotency, and payment edge cases

---

## Project Structure

```text
concert-seat-booking/
├── package.json
├── tsconfig.json
├── README.md
├── server/
│   ├── index.ts            # Express server, static asset serving, expired-hold reaper
│   ├── db.ts               # SQLite schema, WAL setup, concert & 120-seat venue seed
│   ├── bookingService.ts   # Transactional hold, expiry, release, & two-step payment logic
│   ├── routes.ts           # REST API endpoints & structured error handling
│   └── sse.ts              # Server-Sent Events broadcaster
├── client/
│   ├── index.html
│   ├── vite.config.ts
│   ├── tsconfig.json
│   └── src/
│       ├── main.tsx
│       ├── App.tsx
│       ├── api.ts
│       ├── types.ts
│       ├── styles.css
│       └── components/
│           ├── SeatMap.tsx
│           ├── CheckoutPanel.tsx
│           └── BookingReceipt.tsx
└── tests/
    └── booking.test.ts     # Integration & 50-way concurrent race tests
```

---

## Prerequisites

- **Node.js 22.5+ or 24+** (uses built-in `node:sqlite` and native TypeScript execution)
- **npm 10+**

---

## Installation & Running Locally

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Run in development mode** (API on `:3001`, Vite frontend on `:5173` with `/api` proxy):
   ```bash
   npm run dev
   ```
   Open [http://localhost:5173](http://localhost:5173).

3. **Build and run in production mode** (single Express server serving API + built UI on `:3001`):
   ```bash
   npm run build
   npm start
   ```
   Open [http://localhost:3001](http://localhost:3001).

### Optional Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3001` | HTTP server port |
| `HOLD_TTL_SECONDS` | `120` | How long held seats stay reserved (seconds) |
| `DB_PATH` | `./data/concert-booking.db` | SQLite database file path |

---

## Running Tests

```bash
npm test
```

The test suite verifies:
- Seat listing, holding, and manual release
- **50-way concurrent race** for the same seat (`Promise.all`) confirming exactly 1 winner and 49 `409 Conflict` responses
- **Atomic multi-seat holds** (no partial holds when one requested seat is already taken)
- **Automatic hold expiration** and rejection of late payments (`410 HOLD_EXPIRED`) before charging
- **In-flight expiration safety** (voids payment if a hold expires during gateway processing)
- **Declined card handling** (`402`, keeps hold active for retry) and **idempotent booking confirmation**

---

## API Overview

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Health check |
| `GET` | `/api/events` | SSE stream pushing `seats_updated` events |
| `GET` | `/api/show` | Current show metadata, seat statuses, session active hold, and confirmed bookings |
| `POST` | `/api/holds` | Atomically hold 1–6 available seats (`{ seatIds }`) |
| `DELETE` | `/api/holds/:holdId` | Release an active hold early |
| `POST` | `/api/bookings` | Validate active hold, process payment, and mark seats `sold` (`idempotencyKey` supported) |
