-- Independent opt-in subscription; never copy request subscriptions or env IDs.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(1247035970, hashtext(current_schema()));
ALTER TABLE public.admins
    ADD COLUMN IF NOT EXISTS notify_executor_registrations boolean NOT NULL DEFAULT false;
COMMIT;
