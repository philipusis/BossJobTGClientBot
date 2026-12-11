-- Opt-in subscriptions. Existing administrators also start unsubscribed.
-- No environment-dependent recipients or changes to existing outbox records.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(1247035970, hashtext(current_schema()));
ALTER TABLE public.admins
    ADD COLUMN IF NOT EXISTS notify_new_requests boolean NOT NULL DEFAULT false;
COMMIT;
