# TurrantPe

> **Disclaimer:** TurrantPe is a **UPI-inspired payment simulator built for learning**. It does **not** process real money, connect to real banks, or use real payment networks.

## Tech Stack

- **Frontend:** React (Vite), JavaScript, Tailwind CSS v4 (`@tailwindcss/vite`)
- **Backend:** Node.js, Express, JavaScript
- **Database:** PostgreSQL via `pg` (raw SQL, no ORM) and `node-pg-migrate`
- **Local Infrastructure:** Docker Compose

## Project Structure

- `client/` — React frontend (currently displays server & database health)
- `server/` — Express backend with `user`, `account`, `ledger`, `payment`, and `merchant` modules
- `docker-compose.yml` — Local PostgreSQL database container

## How to Run

### 1. Start PostgreSQL

```bash
docker compose up -d
```

### 2. Start the Backend (`server`)

```bash
cd server
npm install
npm run migrate:up
npm run dev
```

The server runs on `http://localhost:4000` by default.

To run the backend test:

```bash
cd server
npm test
```

### 3. Start the Frontend (`client`)

```bash
cd client
npm install
npm run dev
```

Open the local URL printed by Vite (usually `http://localhost:5173`) to see the health status page.
