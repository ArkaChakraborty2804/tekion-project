/**
 * PostgreSQL schema. Migrations are append-only once deployed: add new ones at the end, never edit a shipped one.
 * Every business table carries tenant_id (dealer group); queries always filter by it.
 *
 * Timestamps are ISO-8601 UTC strings (TEXT). They sort and compare correctly as text, and the app's clock can be
 * shifted for demos, so the database never computes "now" itself.
 */

/** Embedding size for the vector store. Providers are asked for exactly this many dimensions. */
export const EMBED_DIM = 768;

export const MIGRATIONS: string[] = [
  `
  CREATE EXTENSION IF NOT EXISTS vector;

  CREATE FUNCTION core.forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;

  CREATE TABLE core.tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL);

  CREATE TABLE core.rooftops (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES core.tenants(id), name TEXT NOT NULL, tz TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
    -- Service calendar: bays, local opening hours, open weekdays (0 = Sunday).
    service_bays INTEGER NOT NULL DEFAULT 3, open_hour INTEGER NOT NULL DEFAULT 8, close_hour INTEGER NOT NULL DEFAULT 17,
    open_days TEXT NOT NULL DEFAULT '1,2,3,4,5,6'
  );

  CREATE TABLE core.users (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sub TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('group_admin','rooftop_manager','service_advisor','approver','analyst','support')),
    rooftop_ids TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE core.customers (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, party_id TEXT,
    full_name TEXT NOT NULL, phone TEXT, email TEXT, language TEXT NOT NULL DEFAULT 'en',
    tz TEXT NOT NULL, phone_hash TEXT, email_hash TEXT, created_at TEXT NOT NULL,
    UNIQUE (tenant_id, party_id)
  );
  CREATE INDEX customers_phone ON core.customers (tenant_id, phone_hash);
  CREATE INDEX customers_email ON core.customers (tenant_id, email_hash);

  CREATE TABLE core.vehicles (
    vin TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, make TEXT NOT NULL, model TEXT NOT NULL, year INTEGER NOT NULL,
    odometer INTEGER, odometer_at TEXT, warranty_end_date TEXT, warranty_end_miles INTEGER,
    loan_end_date TEXT, insurance_renewal_date TEXT, annual_miles INTEGER NOT NULL DEFAULT 12000
  );

  CREATE TABLE core.ownerships (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, vin TEXT NOT NULL REFERENCES core.vehicles(vin),
    customer_id TEXT NOT NULL REFERENCES core.customers(id),
    state TEXT NOT NULL CHECK (state IN ('active','snoozed','possibly_sold','sold','dormant','closed')),
    started_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT, snooze_until TEXT,
    unanswered_count INTEGER NOT NULL DEFAULT 0, last_service_at TEXT, last_service_odometer INTEGER,
    last_ro_csat INTEGER, last_declined TEXT NOT NULL DEFAULT '[]', last_outbound_at TEXT,
    next_check_at TEXT,
    version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX ownerships_one_open ON core.ownerships (vin) WHERE state IN ('active','snoozed','dormant');
  CREATE INDEX ownerships_due ON core.ownerships (tenant_id, next_check_at) WHERE state IN ('active','snoozed','dormant','possibly_sold');

  CREATE TABLE core.opportunities (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, ownership_id TEXT NOT NULL REFERENCES core.ownerships(id),
    type TEXT NOT NULL, need TEXT NOT NULL, tier TEXT NOT NULL, score DOUBLE PRECISION NOT NULL, dedupe_key TEXT NOT NULL,
    status TEXT NOT NULL, rule_id TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '[]', bundle TEXT NOT NULL DEFAULT '[]',
    purpose TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', facts TEXT NOT NULL DEFAULT '{}', draft TEXT, draft_by TEXT,
    suppressed_by TEXT, due_at TEXT, expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX opportunities_dedupe ON core.opportunities (ownership_id, dedupe_key) WHERE status IN ('candidate','pending_approval');
  CREATE INDEX opportunities_status ON core.opportunities (tenant_id, status);

  CREATE TABLE core.approvals (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, opportunity_id TEXT NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('approve','edit','reject','snooze')), reason_code TEXT, detail TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX approvals_opp ON core.approvals (opportunity_id);

  CREATE TABLE core.messages (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, customer_id TEXT NOT NULL,
    ownership_id TEXT, opportunity_id TEXT, direction TEXT NOT NULL CHECK (direction IN ('out','in')),
    purpose TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, status TEXT NOT NULL, intent TEXT, provider_msg_id TEXT,
    channel TEXT NOT NULL DEFAULT 'email', created_at TEXT NOT NULL, send_after TEXT, updated_at TEXT, sent_at TEXT,
    email_status TEXT CHECK (email_status IN ('sent','skipped','failed')), email_html TEXT,
    UNIQUE (provider_msg_id, direction)
  );
  CREATE INDEX messages_customer ON core.messages (tenant_id, customer_id, created_at);
  CREATE INDEX messages_outbox ON core.messages (status, send_after);

  -- In-app notification centre (Digital Garage). One row per delivered outbound message.
  CREATE TABLE core.notifications (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id TEXT NOT NULL, ownership_id TEXT, message_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('safety','service','offer','booking')), title TEXT NOT NULL, body TEXT NOT NULL,
    action TEXT, created_at TEXT NOT NULL, read_at TEXT
  );
  CREATE INDEX notifications_customer ON core.notifications (tenant_id, customer_id, created_at DESC);

  CREATE TABLE core.consents (
    seq BIGSERIAL PRIMARY KEY, id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, customer_id TEXT NOT NULL, purpose TEXT NOT NULL,
    consent_type TEXT NOT NULL CHECK (consent_type IN ('granted','revoked')), source TEXT NOT NULL,
    disclosure_version TEXT NOT NULL, captured_at TEXT NOT NULL
  );
  CREATE INDEX consents_lookup ON core.consents (tenant_id, customer_id, purpose, captured_at);
  CREATE TRIGGER consents_append_only BEFORE UPDATE OR DELETE ON core.consents FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

  CREATE TABLE core.cases (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, ownership_id TEXT, customer_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('safety','problem','callback','question')),
    priority TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('open','acknowledged','resolved')),
    summary TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, acked_by TEXT, acked_at TEXT,
    resolved_at TEXT, resolution TEXT
  );
  CREATE INDEX cases_status ON core.cases (tenant_id, status, created_at);

  CREATE TABLE core.media (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, case_id TEXT NOT NULL REFERENCES core.cases(id), kind TEXT NOT NULL,
    path TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, mime TEXT NOT NULL,
    created_at TEXT NOT NULL, retention_until TEXT NOT NULL, deleted_at TEXT
  );

  CREATE TABLE core.capability_links (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, ownership_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL, revoked_at TEXT, uses INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  );
  CREATE INDEX capability_links_own ON core.capability_links (ownership_id);

  CREATE TABLE core.events (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT NOT NULL, source_event_id TEXT NOT NULL, type TEXT NOT NULL,
    vin TEXT, payload TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','done','dead')) DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, processed_at TEXT,
    UNIQUE (source, source_event_id)
  );
  CREATE INDEX events_pending ON core.events (status, occurred_at);

  CREATE TABLE core.rule_versions (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft','published','retired')), created_by TEXT NOT NULL,
    created_at TEXT NOT NULL, published_at TEXT, UNIQUE (tenant_id, version)
  );

  CREATE TABLE core.recall_findings (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, vin TEXT NOT NULL, campaign TEXT NOT NULL, component TEXT NOT NULL,
    summary TEXT NOT NULL, remedy TEXT NOT NULL DEFAULT '', as_of TEXT NOT NULL, source TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','closed')) DEFAULT 'open', closed_at TEXT,
    -- model: NHTSA lists it for this make/model/year (advisor reviews). vin: DMS/manufacturer confirmed this exact car.
    confirmation TEXT NOT NULL CHECK (confirmation IN ('model','vin')) DEFAULT 'model',
    UNIQUE (vin, campaign)
  );
  -- Recall lookups per "make|model|year" (column name kept as vin for the key).
  CREATE TABLE core.recall_cache (vin TEXT PRIMARY KEY, body TEXT NOT NULL, fetched_at TEXT NOT NULL, source TEXT NOT NULL);

  CREATE TABLE core.ai_calls (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, capability TEXT NOT NULL, prompt_id TEXT NOT NULL, model TEXT NOT NULL,
    input_hash TEXT NOT NULL, output TEXT NOT NULL, validation TEXT NOT NULL, latency_ms INTEGER NOT NULL,
    used_fallback INTEGER NOT NULL, created_at TEXT NOT NULL
  );

  CREATE TABLE core.audit_log (
    seq BIGSERIAL PRIMARY KEY, id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, subject TEXT NOT NULL, detail TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON core.audit_log FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

  CREATE TABLE core.ro_history (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, ownership_id TEXT NOT NULL, vin TEXT NOT NULL,
    ro_id TEXT NOT NULL, closed_at TEXT NOT NULL, odometer INTEGER, csat INTEGER, declined TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, UNIQUE (tenant_id, ro_id)
  );
  CREATE INDEX ro_history_own ON core.ro_history (tenant_id, ownership_id, closed_at);

  CREATE TABLE core.technician_stories (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, ro_id TEXT NOT NULL, vin TEXT NOT NULL,
    make TEXT NOT NULL, model TEXT NOT NULL, customer_complaint TEXT NOT NULL, ai_predicted TEXT,
    ai_predicted_source TEXT CHECK (ai_predicted_source IN ('payload','diagnostic')),
    technician_diagnosis TEXT NOT NULL, technician_action TEXT NOT NULL, override_occurred INTEGER NOT NULL,
    labor_code TEXT NOT NULL, closed_at TEXT NOT NULL,
    embed_status TEXT NOT NULL CHECK (embed_status IN ('pending','embedded','failed')) DEFAULT 'pending',
    embed_attempts INTEGER NOT NULL DEFAULT 0, embed_model TEXT, embed_error TEXT, created_at TEXT NOT NULL,
    UNIQUE (tenant_id, ro_id)
  );
  CREATE INDEX technician_stories_embed ON core.technician_stories (embed_status, created_at);

  CREATE TABLE core.diagnostics (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL, ownership_id TEXT, vin TEXT NOT NULL,
    case_id TEXT, source_kind TEXT NOT NULL CHECK (source_kind IN ('text','image','audio')), complaint TEXT NOT NULL,
    hypothesis TEXT NOT NULL, labor_code TEXT, confidence DOUBLE PRECISION NOT NULL, method TEXT NOT NULL,
    retrieval TEXT NOT NULL, precedents TEXT NOT NULL DEFAULT '[]', resolved_story_id TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX diagnostics_vin ON core.diagnostics (tenant_id, vin, created_at);

  CREATE TABLE core.triage_results (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, case_id TEXT NOT NULL REFERENCES core.cases(id), media_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('image','audio','text')), symbol TEXT NOT NULL, sound TEXT, system TEXT NOT NULL,
    urgency TEXT NOT NULL CHECK (urgency IN ('P1','P2','P3')), description TEXT, transcript TEXT,
    safety INTEGER NOT NULL, safety_reasons TEXT NOT NULL DEFAULT '[]', overridden INTEGER NOT NULL,
    confidence DOUBLE PRECISION NOT NULL, source TEXT NOT NULL, prompt_id TEXT NOT NULL, customer_message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX triage_case ON core.triage_results (tenant_id, case_id);

  CREATE TABLE core.bookings (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, rooftop_id TEXT NOT NULL REFERENCES core.rooftops(id),
    ownership_id TEXT NOT NULL REFERENCES core.ownerships(id), customer_id TEXT NOT NULL, vin TEXT NOT NULL,
    starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, bay INTEGER NOT NULL, services TEXT NOT NULL DEFAULT '[]', milestone TEXT,
    status TEXT NOT NULL CHECK (status IN ('confirmed','cancelled','completed','no_show')), source TEXT NOT NULL,
    dms_status TEXT NOT NULL CHECK (dms_status IN ('pending','synced','failed')) DEFAULT 'pending', dms_appointment_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  -- One confirmed booking per bay per slot: the database itself prevents double-booking.
  CREATE UNIQUE INDEX bookings_bay_slot ON core.bookings (rooftop_id, starts_at, bay) WHERE status = 'confirmed';
  CREATE INDEX bookings_ownership ON core.bookings (ownership_id, starts_at);

  -- DMS write-back outbox: changes TekOrbit must push to the dealer's DMS (appointments, ownership updates).
  CREATE TABLE core.dms_outbox (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL, payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','sent','dead')), attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, next_attempt_at TEXT, created_at TEXT NOT NULL, sent_at TEXT
  );
  CREATE INDEX dms_outbox_pending ON core.dms_outbox (status, next_attempt_at);

  -- Knowledge base (RAG): documents and their passages. Embeddings live in vector_entries (collection 'kb').
  CREATE TABLE knowledge.documents (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('manual','schedule','bulletin','recall','faq','policy')),
    make TEXT, model TEXT, year_from INTEGER, year_to INTEGER, body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','archived')) DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE knowledge.chunks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, doc_id TEXT NOT NULL REFERENCES knowledge.documents(id), idx INTEGER NOT NULL,
    text TEXT NOT NULL, make TEXT, model TEXT, year_from INTEGER, year_to INTEGER,
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
    embed_status TEXT NOT NULL CHECK (embed_status IN ('pending','embedded')) DEFAULT 'pending', embed_model TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX chunks_vehicle ON knowledge.chunks (tenant_id, make, model);
  CREATE INDEX chunks_tsv ON knowledge.chunks USING gin (tsv);
  CREATE INDEX chunks_embed ON knowledge.chunks (embed_status);

  -- Vector store: one row per embedded passage. Vectors from different embedding models are never compared.
  CREATE TABLE knowledge.vector_entries (
    id TEXT NOT NULL, tenant_id TEXT NOT NULL, collection TEXT NOT NULL, model TEXT NOT NULL,
    text TEXT NOT NULL, embedding vector(${EMBED_DIM}) NOT NULL, metadata TEXT NOT NULL,
    make TEXT, vehicle_model TEXT, year INTEGER, created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, collection, model, id)
  );
  CREATE INDEX vector_entries_hnsw ON knowledge.vector_entries USING hnsw (embedding vector_cosine_ops);
  CREATE INDEX vector_entries_vehicle ON knowledge.vector_entries (tenant_id, collection, model, make, vehicle_model);
  `,
  // 2: operational markers.
  `
  CREATE TABLE core.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 3: cached car-model photos (Wikimedia Commons).
  `
  CREATE TABLE core.vehicle_images (
    key TEXT PRIMARY KEY, found BOOLEAN NOT NULL, content_type TEXT, bytes BYTEA, title TEXT, artist TEXT,
    license TEXT, license_url TEXT, source_url TEXT, fetched_at TEXT NOT NULL
  );
  `,
  // 4: people who signed in with Google, and their browser sessions (only a hash of the cookie is stored).
  `
  CREATE TABLE core.accounts (
    id TEXT PRIMARY KEY, google_sub TEXT NOT NULL UNIQUE, email TEXT NOT NULL, name TEXT NOT NULL, picture TEXT,
    demo_cars_at TEXT, created_at TEXT NOT NULL, last_login_at TEXT NOT NULL
  );
  CREATE INDEX accounts_email ON core.accounts (lower(email));
  CREATE TABLE core.sessions (
    token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES core.accounts(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  );
  CREATE INDEX sessions_account ON core.sessions (account_id);
  `,
];
