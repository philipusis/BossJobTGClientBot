-- Existing requests retain all data. Run in the project's target schema.
-- The same initialization lock serializes all schema writers; the request
-- lock prevents concurrent creation while the constraints change.
-- ADD COLUMN appends client_comment after executor_id. Keep that same order
-- in 001_initial.sql; never rebuild a populated table just to reorder columns.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(1247035970, hashtext(current_schema()));
SELECT pg_advisory_xact_lock(1247035972, 0);

ALTER TABLE public.requests ADD COLUMN IF NOT EXISTS client_comment text;
ALTER TABLE public.requests DROP CONSTRAINT IF EXISTS requests_one_contact;

DO $migration$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.requests'::regclass
                   AND conname='requests_at_least_one_contact') THEN
        ALTER TABLE public.requests ADD CONSTRAINT requests_at_least_one_contact
            CHECK (num_nonnulls(client_username, client_email, client_phone) >= 1);
    END IF;
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.requests'::regclass
                   AND conname='requests_comment_length') THEN
        ALTER TABLE public.requests ADD CONSTRAINT requests_comment_length
            CHECK (client_comment IS NULL OR (btrim(client_comment) <> '' AND char_length(client_comment) <= 1500));
    END IF;
END
$migration$;
COMMIT;
