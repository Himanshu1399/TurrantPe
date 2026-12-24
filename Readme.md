# TurrantPe

A UPI-inspired payment simulator for learning how real payment systems handle ledgers, concurrency, failure recovery, and merchant integrations.

> **Disclaimer:** TurrantPe is a **learning simulator only**. It does **not** use real money, real banks, or real payment networks.

---

## Demo & Screenshots

- **Demo Video:** `[Add Demo Video Link Here]`

| Home & Wallet | Send Money & Payment Result |
| :---: | :---: |
| ![Home Dashboard](./docs/screenshot-dashboard.png) | ![Payment Flow](./docs/screenshot-payment.png) |

| Date-Wise History & Money Trail | Merchant Checkout & Demo Shop |
| :---: | :---: |
| ![History & Money Trail](./docs/screenshot-history.png) | ![Checkout & Demo Shop](./docs/screenshot-checkout.png) |

---

## Features

- **Authentication & Security**
  - Signup and login with phone, password, and a 4-digit UPI PIN (both hashed with `bcrypt`).
  - JWT session stored in an `httpOnly` cookie, plus logout and rate limiting on login/signup.
  - 3 wrong UPI PIN attempts lock the PIN for 15 minutes (attempt count resets after the lock expires).
  - Protected APIs: users only see their own accounts, balances, and history; sender account is taken from the logged-in session.
- **Double-Entry Ledger & Accounts**
  - All amounts stored in integer paise (`BIGINT`) using raw SQL (`pg`, no ORM).
  - Every account balance equals the sum of its `DEBIT` and `CREDIT` entries in `ledger_entries`.
  - Test deposits (capped at ₹10,000 per request) debit a `SYSTEM` funding account (`system@turrantpe`).
  - PIN-verified balance check (`Show Balance` / `Hide Balance`).
- **2-Step Bank Simulation & Failure Recovery**
  - Transfers run in two separate transactions via a `SYSTEM` suspense account (`suspense@turrantpe`).
  - Automatic single reversal (`REVERSED`) if the credit step fails.
  - Startup and periodic recovery job that resolves stuck `PENDING` payments, stale `PROCESSING` checkout requests, unlinked refunds, and pending webhooks.
  - **Money Trail**: timestamped timeline of every payment step (`PAYMENT_INITIATED`, `SENDER_DEBITED`, `RECEIVER_CREDITED`, `PAYMENT_REVERSED`, etc.).
  - **Chaos Mode** (only when `ENABLE_CHAOS=true`): simulate Credit Bank failure, 7-second slow credit, or server stop after debit.
- **Real-Time UI**
  - Live balance, history, and Money Trail updates via Server-Sent Events (`/api/events`).
  - Responsive mobile-first layout with bottom navigation, date-wise sorted `/history`, and **Recent & Quick Pay** contacts (only shown after a real transaction).
- **Merchant Payment API & Demo Shop**
  - Register merchants, generate hashed `tp_live_...` API keys (shown once) and `whsec_...` webhook secrets.
  - Create payment requests (`orderId`, `amountPaise`, expiry; one request per `orderId`), approve on `/checkout/:requestId` with UPI PIN, check status, and issue refunds (no double refunds).
  - HMAC-SHA256 signed webhooks with `X-TurrantPe-Event-Id`, `X-TurrantPe-Timestamp`, 5-second timeout, retries, and private-network URL blocking in production.
  - Standalone `demo-shop` app (Express + React + Tailwind) demonstrating end-to-end checkout and webhook verification.

---

## Architecture

```mermaid
flowchart LR
  User["User Browser (React + Vite)"] -->|"JWT Cookie + SSE"| API["TurrantPe Server (Express)"]
  ShopClient["Demo Shop Browser (React)"] -->|"Order Requests"| ShopAPI["Demo Shop Server (Express)"]
  ShopAPI -->|"x-api-key + Payment Requests"| API
  API -->|"Signed HMAC-SHA256 Webhooks"| ShopAPI
  API -->|"Raw SQL (pg) + Row Locks"| DB["PostgreSQL"]
  Recovery["Recovery Job (Startup + Interval)"] -->|"Settle / Reverse / Retry Webhooks"| DB
```

---

## Payment Flow (Debit, Suspense, Credit, Reversal)

Every transfer is split into two database transactions using `suspense@turrantpe` (`SYSTEM` account):

1. **Step 1 — Debit Bank (Transaction 1)**
   - Checks user-scoped idempotency key (`409` on parameter mismatch) and verifies the 4-digit UPI PIN.
   - Locks sender, `suspense@turrantpe`, and receiver rows (`FOR UPDATE`).
   - Debits sender, credits `suspense@turrantpe`, inserts `payments` as `PENDING`, writes 2 `ledger_entries` (`DEBIT` + `CREDIT`), and commits.
2. **Step 2 — Credit Bank (Transaction 2)**
   - Locks the `PENDING` payment, `suspense@turrantpe`, and receiver.
   - Debits `suspense@turrantpe`, credits receiver, marks payment `SUCCESS`, writes 2 `ledger_entries`, and commits.
3. **Reversal (If Credit Fails)**
   - Locks the `PENDING` payment (`FOR UPDATE`), moves funds from `suspense@turrantpe` back to the sender **exactly once**, marks payment `REVERSED`, and logs the Money Trail event.

---

## Failure Scenarios

| What Goes Wrong | How TurrantPe Handles It |
| :--- | :--- |
| **Credit Bank fails in Step 2** | Automatically runs `reversePendingPayment`, returns money from `suspense@turrantpe` to sender, marks payment `REVERSED`, and keeps the checkout request `PENDING` for safe retry. |
| **Server stops after Step 1 (Debit)** | Money stays safely in `suspense@turrantpe` (`PENDING`). On restart, the recovery job settles or reverses it, updates `payment_requests`, and sends the webhook. |
| **Two payments spend the same money** | `FOR UPDATE` row locking serializes concurrent transfers on the account; only one succeeds and the second fails with `409 Insufficient balance`. |
| **Two buyers approve the same checkout** | `approveCheckoutRequest` atomically claims the request as `PROCESSING`; the second buyer gets `409 Conflict`. Stale `PROCESSING` rows are cleaned up by the recovery job. |
| **Duplicate retry / same idempotency key** | `(initiated_by_user_id, idempotency_key)` unique index replays the original payment when parameters match, or returns `409` if sender, receiver, or amount changed. |
| **3 wrong UPI PIN attempts** | Locks the user's UPI PIN for 15 minutes (`423 Locked`). The failed attempt count resets once the lock expires. |
| **Webhook receiver is down or slow** | Webhook requests time out after 5 seconds and retry. Pending deliveries are stored in `webhook_deliveries` and retried by the background job. |
| **Double refund request** | `refundPaymentRequest` locks the `payment_requests` row `FOR UPDATE` and rejects any request not in `PAID` status (`409`). |

---

## Setup & How to Run

### 1. Start PostgreSQL
You can use Docker Compose (from the project root) or your own PostgreSQL / Supabase database:

```powershell
docker compose up -d
```

### 2. Configure & Start TurrantPe Server (`server/`)
Create `server/.env` based on [server/.env.example](file:///c:/Users/jainh/OneDrive/Desktop/TurrantPe/server/.env.example):

```env
PORT=4000
DATABASE_URL=postgres://turrantpe:turrantpe_dev_password@localhost:5432/turrantpe
TEST_DATABASE_URL=postgres://turrantpe:turrantpe_dev_password@localhost:5432/turrantpe_test
CLIENT_ORIGIN=http://localhost:5173
JWT_SECRET=replace-with-a-long-random-secret
ENABLE_CHAOS=false
```

*(Set `ENABLE_CHAOS=true` only if you want to test Chaos Mode locally.)*

Run migrations and start the server (Terminal 1):

```powershell
cd server
npm install
npm run migrate:up
npm run dev
```

### 3. Start TurrantPe Client (`client/`)
In Terminal 2:

```powershell
cd client
npm install
npm run dev
```

Open `http://localhost:5173`.

### 4. Start the Demo Shop (`demo-shop/`)
1. Sign up on TurrantPe (`http://localhost:5173`), open the **Merchant** section, register a merchant, set Webhook URL to `http://localhost:5005/webhook`, and copy the generated `apiKey` and `webhookSecret`.
2. Create `demo-shop/server/.env` based on [demo-shop/server/.env.example](file:///c:/Users/jainh/OneDrive/Desktop/TurrantPe/demo-shop/server/.env.example):

```env
PORT=5005
TURRANTPE_API_URL=http://localhost:4000
TURRANTPE_API_KEY=tp_live_your_merchant_api_key
TURRANTPE_WEBHOOK_SECRET=whsec_your_webhook_secret
SHOP_CLIENT_URL=http://localhost:5174
```

3. Start the Demo Shop backend (Terminal 3):

```powershell
cd demo-shop\server
npm install
npm run dev
```

4. Start the Demo Shop frontend (Terminal 4):

```powershell
cd demo-shop\client
npm install
npm run dev
```

Open `http://localhost:5174` and click **Pay with TurrantPe** on any item.

---

## How to Run Tests

Integration tests run sequentially against a separate PostgreSQL test database (`TEST_DATABASE_URL`, or `turrantpe_test` derived from `DATABASE_URL`):

```powershell
cd server
npm test
```

*(Make sure the `turrantpe_test` database exists before running tests.)*

---

## Tech Stack

- **Frontend:** React, Vite, Tailwind CSS v4 (`@tailwindcss/vite`), React Router, Lucide React
- **Backend:** Node.js, Express, `pg` (raw SQL), `node-pg-migrate`, `bcrypt`, `jsonwebtoken`, `cookie-parser`, `express-rate-limit`
- **Database & Local Infra:** PostgreSQL, Docker Compose

---

## Known Limitations

- Single-currency simulator (`INR` / paise only) with no real bank, NPCI, or KYC integration.
- No real QR code camera scanner or UPI Collect ("Request Money") flow yet.
- `demo-shop` stores its order list in memory (restarting `demo-shop/server` clears its local order list).
- Rate limiting uses the default in-memory store (not shared across multiple server instances).

---

## Future Work

- **Gang Pay:** Split bills and group payments between multiple TurrantPe users.
- **BookMyGang:** Event and ticket booking demo app integrated with the TurrantPe Merchant Payment API.
