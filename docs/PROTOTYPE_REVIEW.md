# TekOrbit prototype: what we have, how it matches the deck, and what's left

Checked on 30 Nov 2026. Today 78 of 78 tests pass and typecheck is clean.
Targets: finished build by **5 Dec**, hand-in by **8 Dec**, **$0 total cost**.

---

## 1. The prototype in plain English

TekOrbit is a single web app. It runs as one Node.js program (Next.js for the screens and the API) with a small file database (SQLite). It does six things:

1. **It listens to the dealer system.** Tekion sends signed messages, such as "car sold", "repair order closed", "mileage updated" or "owner ended". Each one lands in an inbox. Duplicates are ignored, and failures are retried up to 3 times.
2. **It decides what each owner needs next.** Every 60 seconds a rules engine looks at each car and owner and proposes "opportunities":
   - D1: service due, based on an OEM-style mileage and time schedule
   - D2: recall, or work the owner declined last visit
   - D3: accessories (only ever attached to a service message)
   - D4: warranty ending
   - D5: insurance renewal
   - D6: loan ending, which opens a trade-in window
   - D7: review request
   - Win-back: owners at risk of leaving

   Each opportunity gets a priority from P1 (safety) to P5. Related items are bundled into one message.
3. **It checks the rules before anything goes out.** Six things are checked:
   - consent for that purpose (service, safety, marketing)
   - ownership state (sold or snoozed owners are skipped)
   - one shared cap of 2 non-safety messages per 30 days across all departments
   - at least 14 days between messages (28 if the owner isn't replying)
   - offers the owner declined in the last 12 months
   - quiet hours (08:00 to 21:00 in the customer's time zone); an approved message is held until morning, never dropped

   Safety messages skip the cap and quiet hours.
4. **A person approves.** Drafts wait in the Approval Queue, where an advisor can approve, edit, reject or snooze them. Two safeguards apply:
   - **Four-eyes rule:** you can't approve your own edit.
   - **Earned auto-send:** each message type can be switched to auto-send, but only after 20 human approvals of that type, and never for recalls or problems. It is off by default.
   - **Recalls:** these send a fixed safety notice at once and open a P1 case for an advisor.
5. **The customer can talk back.** The customer gets a secure link (valid 72 hours) to two pages:
   - A **reply page**: send text, a photo or an engine-sound recording.
   - The **Digital Garage**: the vehicle "passport", maintenance roadmap with costs, equity, loyalty tier, recalls, a chat that answers from the car's facts, and a "Book" button.

   Words like "brakes failed" always open a P1 case and send a fixed safety reply. AI is never allowed to downgrade a safety issue.
6. **It keeps an audit trail.** Every decision, whether automatic or human, goes into a hash-chained, append-only log that can be verified.

**AI** is used for:
- reading replies
- looking at photos and listening to sounds
- garage chat
- diagnosis hints taken from past technician repairs ("technician stories")

It runs on Gemini or OpenAI, chosen in settings, or can be turned off (rules only). Every AI answer is:
- schema-checked
- fact-checked, so any number must appear in the real data
- logged
- replaced by a fixed template if it fails

**The staff console** has eight tabs: Executive Overview, Approval Queue, Cases & Safety, Customer 360, Churn & Closed Loop, Journey Rules, Audit & Governance, and Demo Controls. What you see depends on your role: analysts never see names or message text.

**Security today:** the app only runs on your own machine (127.0.0.1). Customer pages switch themselves off on any other address. Staff login on a shared server needs a real login provider (OIDC); the demo uses a local identity picker.

---

## 2. Slide by slide: deck against code

Key: ✅ built · 🟡 partly built · ❌ not built · ⚠️ the code says the opposite

### Slide 1: Problem
| Claim | Status |
|---|---|
| Cox 2025 stats | Not in code. "12% fewer visits" and "30 points more likely to rebuy" (74% vs 44%) are sourced in [SOURCES.md](SOURCES.md). "Only a quarter book at purchase" has **no source**. |

### Slide 2: Solution (5 features)
| Feature | Status | Reality |
|---|---|---|
| 1. Safety and recall alerts in under 60 s | 🟡 | Brake words and photos open a P1 case within about 2 s. But recalls are only checked once, when the demo data is created. The live screen may not refresh after the engine processes an event. There is no real staff alert (no sound, no page). A brake question in garage chat opens **no** case. |
| 2. Smart maintenance reminders | 🟡 | Mileage and time schedule work. "Mileage velocity" is a fixed 12,000 miles/year, never updated. |
| 3. Smart bundling | ✅ | Accessories never go out alone. Warranty and insurance can be bundled into a service message. |
| 4. Shared budget and quiet hours | ✅ | 2 per 30 days across the group, 08:00 to 21:00 local, held rather than dropped. |
| 5. Resale detection and privacy | 🟡 | Detected from a new deal, an RO from a different customer, an "ownership ended" event or a "sold" reply. **Privacy is not protected:** the old owner's garage link keeps working and shows updated car data. Pending offers stay in the queue. There is no "trade-in" or "ownership-sync" event. |
| Flow: Event, AI, unified touchpoint, customer, 1-click booking | 🟡 | Everything up to the customer works. **Booking only creates a "please call me" case.** |

### Slide 3: Lifecycle flow
| Step | Status |
|---|---|
| 1. Ingestion without duplicates | ✅ |
| 2. AI reads intent and drafts | 🟡 AI reads replies. Outbound drafts are **templates**, not AI-written. |
| 3. Policy check | ✅ |
| 4. "Transactional auto, offers need review" | ⚠️ Nothing is auto by default. "RO status" messages don't exist. |
| 5. Email plus in-app notification, pick a slot, bay reserved in DMS | ❌ There's no email, no customer notifications, no slot picker and no DMS write-back. The only channel is a fake SMS sandbox. |

### Slide 4: Product flow and tech stack
| Item | Status |
|---|---|
| Verified, deduplicated inbox; replies come back | ✅ Replies are stored as messages and cases rather than in the same event inbox. That's fine to say loosely. |
| Email with unsubscribe | ❌ |
| Hash-chained audit | ✅ |
| Tech stack "Claude Haiku 5.5" | ⚠️ The code uses Gemini or OpenAI. |
| Tech stack "PostgreSQL, pgvector" | ⚠️ The code uses SQLite only. Postgres is just the production plan. |
| Tech stack "Next.js, React, Tailwind, Node, TypeScript, SQLite" | ✅ |

### Slide 5: Approval mechanism
| Claim | Status |
|---|---|
| Auto: service due, review, bundled accessories | 🟡 Possible, but only after you switch it on and 20 human approvals have built up. |
| Auto: booking confirmations | ❌ (there's no booking) |
| Auto: fact-checked answers, snooze, unsubscribe | ✅ (STOP and SNOOZE are automatic) |
| Advisor: safety recalls | ⚠️ The code sends the fixed recall notice **immediately** and then opens an advisor case. That is arguably safer; change the slide wording. |
| Advisor: warranty and trade-in offers | ⚠️ The code allows auto-send for these. |
| Advisor: any price mentioned | ❌ There's no price detector, and service drafts include "$410"-style estimates. |
| Advisor: complaints, car sold | ✅ These become cases. |
| EARNED: 20 approvals | ✅ |
| ESCALATED: risky words | 🟡 Yes for incoming customer words. A risky outgoing draft is silently held back, not sent to an advisor. |
| DOWNGRADED: complaints rise, autonomy off | ❌ |
| AUDITED | ✅ |

### Slide 6: Architecture
| Component | Status |
|---|---|
| Tekion APC webhooks and write-back | 🟡 Webhooks in. **No write-back.** The signature scheme is our guess, since Tekion docs weren't available. |
| Operational DB and audit | ✅ |
| Knowledge base (manuals, recalls, bulletins, technician notes) | 🟡 Only technician stories are in the vector store. |
| Journey Engine priority ranking | ✅ |
| AI Gateway: PII redaction, KB-grounded drafts with citations, template fallback | 🟡 Redaction and fallback ✅. **No citations, and drafts aren't KB-grounded.** |
| Policy Gate | ✅ |
| Staff Console with 360 and role masking | ✅ |
| Notifications (email, in-app) | ❌ |
| Digital Garage: status, Q&A, photo/audio | ✅ The Q&A answers from the car's facts, not from manuals. |
| Diagram labels "2.4.0.2m" and "2.1.4m" | These look like leftover artefacts. Remove them from the slide. |

### Slide 7: Knowledge base and RAG
| Step | Status |
|---|---|
| Sources: OEM manuals, FAQs, bulletins | ❌ OEM schedules are hard-coded tables, and there are no FAQs or bulletins. |
| Sources: technician stories | ✅ |
| Chunk and tag by make/model/year | ❌ |
| "Embed · Claude Haiku 5.5" | ⚠️ **Claude has no embedding model.** The code uses Gemini or OpenAI embeddings. |
| Vector search | ✅ Simple in-app search, fine up to about 50k items. |
| Grounded answer and fact check | ✅ |
| Cited answer ("per your 2019 Camry guide") | ❌ |

### Slide 8: 5-year journey
| Stage | Status |
|---|---|
| Month 0: welcome and onboarding | ❌ There's no welcome message type. |
| Month 6: first service with 1-click booking | 🟡 The reminder works; booking is "call me". |
| Month 18: seasonal bundle (wipers, tire rotation) | ❌ Bundles are only service plus warranty, insurance or accessories. |
| Month 26: brake photo escalation | ✅ |
| Month 35: warranty, 30 days before | ⚠️ The code uses a 60-day window. |
| Month 48: positive equity trade-in | ⚠️ The code triggers on loan maturity (90 days). The equity estimate stops at 36 months and is shown only in the garage. |
| Resale, then a new journey | ✅ (on a new deal) |

### Slide 9: What Tekion has vs what we add
This is positioning, so there's no code to check. Items 2, 3 and 4 are built. Items 1 and 5 are partly built (see above).

### Slide 10: Business impact
| Number | Problem |
|---|---|
| 54% → 72% retention | **Misread.** Per our own sources, 72% was the 2023 figure and 54% is today's. Neither is a TekOrbit result. |
| $380 → $435 RO | **$380 has no source.** Cox's average is $261. |
| 2.5 h saved, 65% less phone tag | No source. Label it as a target. |
| $334,950 per store | Illustrative. Say so on the slide. |
| "No email or notification cost" | True once we use Gmail SMTP and in-app notifications. |

The app dashboard shows real counts (pending, P1, sent, opt-outs, held) plus churn "revenue at risk". It shows no retention or ROI numbers. One label is false when auto-send is on: "Every non-templated message is approved by staff".

### Things we built that the deck doesn't mention (worth a line or a demo)
- Churn risk scoring with reasons, plus a win-back voucher that is never auto-sent
- Closed-loop learning: technician stories feed diagnosis hints, with an AI-vs-technician accuracy dashboard
- Spanish templates and Hinglish keyword support
- Versioned journey rules with impact preview and guardrails
- Four-eyes approval, with policy rechecked at approval time
- Loyalty tiers and points
- Photo EXIF/GPS stripping, media auto-deletion, a Prometheus metrics endpoint
- Demo time machine (move the clock forward 180 days)

---

## 3. Decisions we need from the team

1. **AI provider.** The deck says Claude Haiku 5.5. That costs money (about $0.10 per million input tokens, so cheap but not $0), and Claude can't do embeddings. **Recommendation: use the Gemini 3.8 Flash free tier, which already works,** and change the deck to "Gemini 3.8 Flash (free tier), provider-pluggable". Only synthetic data goes to it.
2. **Public customer pages.** Judges can only try the Garage and reply page if we expose them online. Our own [SECURITY.md](SECURITY.md) forbids this today. **Recommendation: allow them only in a demo mode with safeguards:**
   - synthetic data only
   - 24-hour links
   - a "demo – don't enter real data" banner
   - rate limits
   - a kill switch

   Record this as an exception in SECURITY.md. The alternative is a recorded walkthrough only.
3. **Where the code and the deck disagree, which side changes?** Recommendation:
   - **Change the code** to match the deck: warranty window of 30 days, no auto-send for warranty and trade-in offers, a price detector, the downgrade rule, and welcome, seasonal and equity journey steps.
   - **Change the deck** to match the code: recalls send immediately and the advisor owns follow-up; SQLite instead of Postgres; Gemini instead of Claude; fix the slide 10 numbers.
4. **Postgres migration.** **Recommendation: don't** migrate in 5 days. Say "SQLite in the prototype, Postgres with pgvector in production".

---

## 4. What "finished" means, and the $0 setup

| Need | $0 choice | Notes |
|---|---|---|
| Hosting | **Render free web service** (Docker, Node 24). Backup: Railway trial ($5 credit, no card) | It sleeps after 15 minutes idle and wipes its disk, so the app must **re-seed demo data on boot**. Keep it awake with a free pinger during judging. Cloudflare quick tunnels don't support SSE, so they're out. Hugging Face Docker Spaces now need a paid plan. |
| Staff login | **Auth0 free** | One demo account per role (admin, advisor, analyst). Credentials go in the hand-in notes, not in git. We must add a sign-in screen, since today there's only a dev picker. |
| Email | **Gmail SMTP** from a dedicated demo account (app password) | No domain needed, about 500 per day. Add unsubscribe headers and a signed unsubscribe link. |
| AI | **Gemini free tier** | Falls back to rules-only when rate-limited. Free-tier data may be used by Google, so synthetic data only. |
| In-app notifications | Built in-app (SSE is already there) | Free |

Not verified: exact Gemini free-tier rate limits, Gmail's daily cap and Render's card policy. Check each when signing up.

---

## 5. Work list

### Must do (the deck's core story)
1. **Email channel:** an email provider behind the existing `Provider` interface, a branded HTML email, an unsubscribe link and an email preview in the queue.
2. **Customer in-app notification centre:** a bell and drawer in the Garage, with a "Book now" deep link.
3. **Real 1-click booking:**
   - slot picker (days and times)
   - confirmation card ("Bay 3, Tue 10:00") and an .ics download
   - an auto-sent booking-confirmation message
   - a simulated DMS write-back (a booking record plus an audit entry), labelled honestly as simulated
4. **Approval rules matching slide 5:**
   - a price detector that sends drafts mentioning prices to an advisor
   - warranty (D4) and trade-in (D6) never auto-sent
   - a risky outgoing draft goes to an advisor instead of being silently held
   - autonomy switches off when complaints rise
   - a demo setting that turns auto-send on for service and review messages so judges can see it
5. **Fix bugs found in the audit:**
   - a safety question in garage chat must open a P1 case
   - revoke the old owner's links when a car is sold, and close their pending offers
   - refresh the live screen after the engine processes events
   - check recalls on a schedule, not only at seed time
   - on the repair-order path, the new owner is also marked "possibly sold" (looks wrong)
6. **Deployment:**
   - Dockerfile
   - re-seed on boot
   - Auth0 login screen
   - demo-mode customer pages with safeguards (if decision 2 is yes)
   - correct client IP behind Render's proxy for rate limits

### Should do (judge impact)
7. **Knowledge base with citations:**
   - Add a small set of synthetic documents: dealer FAQs, manual excerpts, a bulletin.
   - Chunk them and tag each chunk by make, model and year.
   - Retrieve only chunks that match the vehicle.
   - Show sources under each chat answer.
8. **Journey steps from slide 8:**
   - month-0 welcome
   - seasonal bundle (wipers, tire rotation)
   - warranty reminder 30 days before expiry
   - positive-equity trade-in
   - real mileage velocity from odometer history
9. **UI polish:**
   - re-skin to the deck's navy and teal using the existing CSS variables
   - an autonomy panel (auto vs advisor vs held) on Overview
   - a 5-year journey timeline in Customer 360
   - a mobile pass on the Garage
   - a proper logo
   - empty and error states
   - Rules as a form instead of raw JSON
   - smaller car images
10. **Dashboard honesty:** remove the "Live DMS feed" and "every message approved" labels, or make them true.

### Nice to have
- Staff sound or desktop alert for P1 cases.
- A guided "judge tour" button that walks through the demo.

---

## 6. Schedule (30 Nov – 5 Dec, buffer to 8 Dec)

| Day | Goal |
|---|---|
| **Sun 30 Nov** | Make decisions 1 to 4. Sign up for Render, Auth0, a Gmail demo account and a Gemini key. Fix the bugs (item 5). |
| **Mon 1 Dec** | Email channel and unsubscribe (1). In-app notification centre (2). |
| **Tue 2 Dec** | Booking: slot picker, confirmation, write-back (3). Approval rules (4). |
| **Wed 3 Dec** | Knowledge base with citations (7). Journey steps (8). |
| **Thu 4 Dec** | UI polish (9, 10). Dockerfile, Auth0 and the Render deploy (6). First public test. |
| **Fri 5 Dec** | **Feature freeze.** Full demo run on the public URL from a phone and a laptop. Fix only blockers. Record a backup demo video. Update the deck (section 2 fixes). |
| 6–8 Dec | Buffer, rehearsal, hand-in notes (URL, demo accounts, walkthrough script). |

Rule of thumb: if something from "Should do" isn't working by Wed night, cut it and fix the matching slide instead.

---

## 7. Deck fixes (copy-ready)

- **Every "Claude Haiku 5.5" becomes** "Gemini 3.8 Flash (free tier), provider-pluggable". Note that Claude has no embedding model, so "Embed · Claude" can't stay in any case.
- **Tech stack:** "SQLite (prototype) → PostgreSQL + pgvector (production)".
- **Slide 5, safety recalls:** "Recall notice sends instantly (fixed, approved template); an advisor owns the follow-up call."
- **Slide 3 vs slide 5:** make them agree on whether bundled accessory offers auto-send. Recommendation: "auto after 20 approvals".
- **Slide 6:** remove the "2.4.0.2m" and "2.1.4m" labels.
- **Slide 8, month 48:** "loan maturity / equity window", unless we build item 8.
- **Slide 10:**
  - Drop "54% → 72% with TekOrbit". Use "Only 54% return to the dealer by Year 2 (Cox 2025); target: recover toward the 2023 level of 72%".
  - Replace $380 with Cox's $261 average, or label the figure as an assumption.
  - Mark 2.5 h, 65% and $334,950 as "projection / target".
- **Slide 1:** find a source for "only about a quarter book that first visit at purchase", or remove it.
