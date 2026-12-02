# TekOrbit: System Design

Four diagrams, one per slide.
Channels: **email** and the **in-app notification centre** only (no SMS or WhatsApp).
AI answers are **grounded in a knowledge base** through retrieval-augmented generation (RAG).

---

## Slide 1: Components

```mermaid
flowchart LR
  classDef ext fill:#1E293B,stroke:#64748B,color:#E2E8F0
  classDef core fill:#0B1F44,stroke:#2563EB,color:#FFFFFF
  classDef ai fill:#2E1065,stroke:#8B5CF6,color:#FFFFFF
  classDef data fill:#052E2B,stroke:#10B981,color:#FFFFFF
  classDef ui fill:#3B1D06,stroke:#F59E0B,color:#FFFFFF

  DMS["Tekion APC"]:::ext
  ENG["Journey Engine"]:::core
  POL["Policy Gate"]:::core
  AI["AI Gateway · Gemini 3"]:::ai
  KB[("Knowledge Base<br/>Vector Database")]:::data
  DB[("Operational DB<br/>+ Audit Log")]:::data
  NOT["Notifications"]:::ext
  STF["Staff Console"]:::ui
  GAR["Digital Garage"]:::ui

  DMS -->|events| ENG
  ENG <--> DB
  ENG -->|draft request| AI
  GAR -->|question| AI
  AI <-->|retrieve| KB
  AI -->|critical draft| STF
  AI -.->|routine: auto| POL
  AI -->|answer| GAR
  STF -->|approve| POL --> NOT
  NOT -->|email + in-app| GAR
  NOT -->|replies| ENG
  GAR -->|reply / upload| ENG
  ENG -.->|write-back| DMS
```

### Slide text: what each component does

- **Tekion APC**: the source of truth. It sends deal, repair-order and vehicle events through signed webhooks and receives bookings and ownership updates back.
- **Journey Engine**: turns events into the next best step for each owner, such as service due, recall, warranty end or a trade-in window. Deterministic rules set the step (D1–D7) and its priority (P1–P5). It also handles replies, and safety keywords always go first.
- **Policy Gate**: nothing goes out unless it passes. Routine messages reach it directly (auto-send); critical ones only after an advisor approves. It checks consent, respects quiet hours, caps how often an owner is contacted, and schedules each send.
- **AI Gateway · Gemini 3**: writes message drafts and answers owner questions using only facts from the knowledge base, with citations. It redacts personal data first and fact-checks every output. If a check fails, a fixed template is used instead.
- **Knowledge Base · Vector Database**: owner manuals, maintenance schedules, service bulletins, recalls, dealer FAQs and technician stories, searchable by meaning.
- **Operational DB + Audit Log**: customers, vehicles and journey state, plus a tamper-evident record of every decision and message.
- **Notifications**: email and the in-app notification centre. Every email has an unsubscribe link, and in-app updates arrive live.
- **Staff Console**: advisors review and approve critical drafts (safety, pricing, complaints), work cases and see a 360° view of each customer. Personal data is masked by role.
- **Digital Garage**: the owner's portal, opened from a secure link. It shows the vehicle's status, has ask-anything chat, and takes photo or noise uploads for diagnosis.

**One-liner:** rules decide, the knowledge base supplies facts, AI writes, humans approve, and code enforces safety and consent.

---

## Slide 2: Knowledge base and RAG

```mermaid
flowchart LR
  classDef src fill:#1E293B,stroke:#64748B,color:#E2E8F0
  classDef step fill:#2E1065,stroke:#8B5CF6,color:#FFFFFF
  classDef store fill:#052E2B,stroke:#10B981,color:#FFFFFF
  classDef out fill:#3B1D06,stroke:#F59E0B,color:#FFFFFF

  subgraph IN["Sources"]
    S1["OEM Manuals"]:::src
    S2["Bulletins & Recalls"]:::src
    S3["Dealer FAQs"]:::src
    S4["Technician Stories"]:::src
  end

  CH["Chunk + Tag"]:::step
  EM["Embed · Gemini 3"]:::step
  VS[("Vector Database")]:::store
  Q["Question / Draft Task"]:::step
  LLM["Grounded Answer · Gemini 3"]:::step
  CK["Fact Check"]:::step
  A["Cited Answer"]:::out

  S1 & S2 & S3 & S4 --> CH --> EM --> VS
  Q --> VS -->|top-k chunks| LLM --> CK --> A
```

### Slide text: how the knowledge base works

- **Sources**: OEM owner manuals and maintenance schedules, service bulletins and safety recalls, dealer FAQs and policies (prices, hours, loaners), and technician stories from closed repair orders.
- **Chunk + Tag**: each document is split into short passages, and each passage is tagged with make, model, year and dealership, so answers only use content that fits the owner's vehicle.
- **Embed · Gemini 3**: each passage becomes a vector that captures its meaning, so "squeaky brakes" finds "brake pad wear indicator".
- **Vector Database**: stores the passages and returns the closest matches to a question in milliseconds.
- **Question / Draft Task**: an owner's question in the Digital Garage chat, or the engine asking for a message draft. The search is filtered to that owner's vehicle.
- **Grounded Answer · Gemini 3**: the model answers only from the retrieved passages, not from general memory.
- **Fact Check**: every answer is checked against its sources. If a claim isn't supported or a price hasn't been approved, a safe fixed reply is used instead.
- **Cited Answer**: an answer the owner or advisor can trust, with its source shown ("per your 2019 Camry maintenance guide").

**One-liner:** the AI only says what our documents say, and it shows where it found it.
