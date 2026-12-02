# DMS Simulator

A small, separate app that stands in for the dealer's DMS (Tekion APC) until real partner access exists. Dealership
actions in its console fire **HMAC-signed webhooks** at TekOrbit over HTTP. TekOrbit **writes booked appointments
back** to it through a signed API. It has its own database and never reads TekOrbit's. The look follows the Tekion
palette (teal `#00C3B4`, charcoal `#222630`, `#0A0C10`). Synthetic data only.

## Run (next to TekOrbit)

```bash
cd simulator
npm install
npm run init      # copies the shared webhook secret from ../.env, creates the write-back secret on both sides
npm run dev       # http://127.0.0.1:8790 (restart TekOrbit once after init so it picks up DMS_WRITEBACK_URL)
```

## What it does

| Console section | Sends / receives |
|---|---|
| Journey presets | One click creates a car at month 0, 6, 18, 26, 34 or 35 of its ownership, with history dated in the past (`deal.funded`, `ro.closed`, `vehicle.updated`). |
| Sales & fleet | Fund a deal, with consent captured at the sale (`deal.funded`). Update mileage (`vehicle.updated`). Resell to a new owner (`deal.funded`, which ends the previous journey). |
| Service desk | Open and close repair orders: rating, declined work, recall repairs and the technician's story (`ro.closed`). |
| Recalls | Issue a recall to exact VINs (`recall.issued`). TekOrbit sends the safety notice and opens a P1 case. |
| Appointment book | Receives TekOrbit's write-backs (`POST /api/tekorbit/writeback`). The bay is reserved here. |
| Security tests | A replayed event (ignored as a duplicate), a wrong signature (401) and a stale timestamp (401). |
| Webhook log | Every request in both directions, with TekOrbit's response. |

Contract: `../docs/CONTRACT.md`. Settings are in `simulator/.env`: `TEKORBIT_URL`, `TENANT_ID`, `TEKION_WEBHOOK_SECRET`,
`DMS_WRITEBACK_SECRET`, and `DATABASE_URL` (empty means an embedded Postgres under `.data/`; when deployed, set it to the
`mock_dms` Neon database).

The app binds to 127.0.0.1 only. Before it goes public it needs a login (planned with deployment), because anyone who
can reach it can send events to TekOrbit.
