-- JobsTGBot: initial PostgreSQL schema (8 tables).
-- Run against an empty project database with psql -X -v ON_ERROR_STOP=1 -f.
-- submission_key is generated when rendering a service selection button.
-- Rate-limit checks and request insertion must share
-- a transaction and a common transaction-level advisory lock in the backend.

BEGIN;

CREATE TABLE public.services (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY CHECK (id > 0),
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    active boolean NOT NULL DEFAULT true,
    sort_order integer NOT NULL DEFAULT 0
);

CREATE TABLE public.admins (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY CHECK (id > 0),
    telegram_user_id bigint NOT NULL UNIQUE CHECK (telegram_user_id > 0),
    name text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    notify_new_requests boolean NOT NULL DEFAULT false,
    notify_executor_registrations boolean NOT NULL DEFAULT false
);

CREATE TABLE public.executors (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY CHECK (id > 0),
    telegram_user_id bigint UNIQUE CHECK (telegram_user_id > 0),
    telegram_username text,
    name text NOT NULL,
    phone text,
    email text,
    active boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE public.executor_services (
    executor_id bigint NOT NULL REFERENCES public.executors(id),
    service_id bigint NOT NULL REFERENCES public.services(id),
    PRIMARY KEY (executor_id, service_id)
);

CREATE TABLE public.requests (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY CHECK (id > 0),
    submission_key uuid NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    service_id bigint NOT NULL REFERENCES public.services(id),
    client_telegram_user_id bigint NOT NULL CHECK (client_telegram_user_id > 0),
    client_name text NOT NULL,
    client_username text,
    client_email text,
    client_phone text,
    executor_id bigint REFERENCES public.executors(id),
    client_comment text,
    CONSTRAINT requests_comment_length CHECK (
        client_comment IS NULL OR (btrim(client_comment) <> '' AND char_length(client_comment) <= 3000)
    ),
    CONSTRAINT requests_nonempty_contact CHECK (
        (client_username IS NULL OR btrim(client_username) <> '') AND
        (client_email IS NULL OR btrim(client_email) <> '') AND
        (client_phone IS NULL OR btrim(client_phone) <> '')
    )
);

CREATE TABLE public.invitations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY CHECK (id > 0),
    kind text NOT NULL CHECK (kind IN ('admin', 'executor')),
    token_hash text NOT NULL UNIQUE CHECK (btrim(token_hash) <> ''),
    created_by_admin_id bigint REFERENCES public.admins(id),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    used_at timestamptz,
    used_by_telegram_user_id bigint CHECK (used_by_telegram_user_id > 0),
    executor_id bigint REFERENCES public.executors(id) CHECK (executor_id IS NULL OR kind = 'executor'),
    CONSTRAINT invitations_usage_pair CHECK (
        (used_at IS NULL) = (used_by_telegram_user_id IS NULL)
    )
);

CREATE TABLE public.notifications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY CHECK (id > 0),
    event_key text NOT NULL UNIQUE CHECK (btrim(event_key) <> ''),
    bot_id bigint NOT NULL CHECK (bot_id > 0),
    recipient_chat_id bigint NOT NULL CHECK (recipient_chat_id <> 0),
    request_id bigint REFERENCES public.requests(id),
    executor_id bigint REFERENCES public.executors(id),
    payload jsonb NOT NULL,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz,
    locked_until timestamptz,
    sent_at timestamptz,
    telegram_message_id bigint,
    last_error text
);

CREATE TABLE public.telegram_updates (
    bot_id bigint NOT NULL CHECK (bot_id > 0),
    update_id bigint NOT NULL CHECK (update_id >= 0),
    payload jsonb NOT NULL,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'processed', 'failed')),
    received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz,
    locked_until timestamptz,
    last_error text,
    PRIMARY KEY (bot_id, update_id)
);

CREATE INDEX services_active_sort_idx
    ON public.services (sort_order, id) WHERE active;
CREATE INDEX executor_services_service_idx
    ON public.executor_services (service_id, executor_id);
CREATE INDEX requests_created_at_idx ON public.requests (created_at);
CREATE INDEX requests_client_created_at_idx
    ON public.requests (client_telegram_user_id, created_at);
CREATE INDEX requests_service_idx ON public.requests (service_id);
CREATE INDEX requests_executor_idx ON public.requests (executor_id);
CREATE INDEX invitations_creator_idx ON public.invitations (created_by_admin_id);
CREATE INDEX notifications_request_idx ON public.notifications (request_id);
CREATE INDEX notifications_executor_idx ON public.notifications (executor_id);
CREATE INDEX notifications_pending_idx
    ON public.notifications (next_attempt_at NULLS FIRST, id)
    WHERE status = 'pending';
CREATE INDEX notifications_locked_idx
    ON public.notifications (locked_until) WHERE status = 'sending';
CREATE INDEX telegram_updates_pending_idx
    ON public.telegram_updates (next_attempt_at NULLS FIRST, received_at)
    WHERE status = 'pending';
CREATE INDEX telegram_updates_locked_idx
    ON public.telegram_updates (locked_until) WHERE status = 'processing';

COMMENT ON COLUMN public.requests.submission_key IS
    'Backend-generated UUID for one submission; retries reuse the same key.';
COMMENT ON COLUMN public.invitations.token_hash IS
    'Hash of the random invitation token; never store the raw token here.';
COMMENT ON COLUMN public.invitations.used_by_telegram_user_id IS
    'External Telegram user ID; may belong to either role, so this is not a foreign key.';
COMMENT ON TABLE public.notifications IS
    'Transactional outbox. Insert with the business change; send after commit.';
COMMENT ON TABLE public.telegram_updates IS
    'Durable Telegram inbox, deduplicated separately for each bot; not a dialog session store.';

COMMIT;
