-- Run with psql -X -v ON_ERROR_STOP=1 -f db/verify.sql.
-- Transactional fixtures are rolled back; identity sequences are not advanced.
BEGIN;

DO $verify$
DECLARE
    service_id bigint := 9000000000000001;
    admin_id bigint := 9000000000000002;
    executor_id bigint := 9000000000000003;
    request_id bigint := 9000000000000004;
    notification_id bigint := 9000000000000005;
    invitation_id bigint := 9000000000000006;
    submission uuid := '6763b8c2-9ec7-4e31-bd49-dc3ea80b01ed';
    found_tables integer;
BEGIN
    SELECT count(*) INTO found_tables
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      AND table_name IN ('services', 'admins', 'executors', 'executor_services',
                        'requests', 'invitations', 'notifications', 'telegram_updates');
    IF found_tables <> 8 THEN
        RAISE EXCEPTION 'Expected 8 project tables, found %', found_tables;
    END IF;

    INSERT INTO public.services (id, title) OVERRIDING SYSTEM VALUE
        VALUES (service_id, 'Schema verification');
    INSERT INTO public.admins (id, telegram_user_id, name) OVERRIDING SYSTEM VALUE
        VALUES (admin_id, 900000001, 'Schema verification');
    IF (SELECT notify_new_requests FROM public.admins WHERE id = admin_id) IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'New administrator must start unsubscribed';
    END IF;
    IF (SELECT notify_executor_registrations FROM public.admins WHERE id = admin_id) IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'Executor registration subscription must default to false';
    END IF;
    INSERT INTO public.executors (id, telegram_user_id, name) OVERRIDING SYSTEM VALUE
        VALUES (executor_id, 900000001, 'Schema verification');
    IF (SELECT active FROM public.executors WHERE id = executor_id) THEN
        RAISE EXCEPTION 'New executor must be inactive';
    END IF;
    INSERT INTO public.executor_services VALUES (executor_id, service_id);
    INSERT INTO public.requests
        (id, submission_key, service_id, client_telegram_user_id, client_name, client_phone)
        OVERRIDING SYSTEM VALUE
        VALUES (request_id, submission, service_id, 900000002, 'Schema verification', '+7 000 000-00-00');
    INSERT INTO public.invitations (id, kind, token_hash, created_by_admin_id)
        OVERRIDING SYSTEM VALUE
        VALUES (invitation_id, 'executor', 'schema-verification-token-hash', admin_id);
    INSERT INTO public.notifications (id, event_key, bot_id, recipient_chat_id, request_id, payload)
        OVERRIDING SYSTEM VALUE
        VALUES (notification_id, 'schema-verification-notification', 900000003, -900000004,
                request_id, '{"text":"Schema verification"}'::jsonb);
    INSERT INTO public.telegram_updates (bot_id, update_id, payload)
        VALUES (900000003, 900000005, '{}'::jsonb), (900000004, 900000005, '{}'::jsonb);

    BEGIN
        INSERT INTO public.requests
            (id, submission_key, service_id, client_telegram_user_id, client_name, client_email)
            OVERRIDING SYSTEM VALUE
            VALUES (request_id + 100, submission, service_id, 900000002, 'Duplicate', 'test@example.invalid');
        RAISE EXCEPTION 'Duplicate submission_key was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    UPDATE public.requests SET client_email = 'test@example.invalid',
        client_username = 'schema_verification', client_comment = 'Optional comment' WHERE id = request_id;

    BEGIN
        UPDATE public.requests SET client_phone = NULL,client_email = NULL,client_username = NULL WHERE id = request_id;
        RAISE EXCEPTION 'Missing contact was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        UPDATE public.requests SET client_comment = repeat('x',1501) WHERE id = request_id;
        RAISE EXCEPTION 'Oversized comment was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        UPDATE public.requests SET executor_id = 9000000000000099 WHERE id = request_id;
        RAISE EXCEPTION 'Nonexistent executor was accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO public.executor_services VALUES (executor_id, service_id);
        RAISE EXCEPTION 'Duplicate executor/service pair was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    BEGIN
        UPDATE public.invitations SET used_at = CURRENT_TIMESTAMP WHERE id = invitation_id;
        RAISE EXCEPTION 'Partially consumed invitation was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO public.notifications (id, event_key, bot_id, recipient_chat_id, payload)
            OVERRIDING SYSTEM VALUE
            VALUES (notification_id + 100, 'schema-verification-notification', 900000003, 900000004, '{}');
        RAISE EXCEPTION 'Duplicate notification was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO public.telegram_updates (bot_id, update_id, payload)
            VALUES (900000003, 900000005, '{}');
        RAISE EXCEPTION 'Duplicate Telegram update was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    RAISE NOTICE 'OK: 8 tables, relationships, defaults, contact checks and duplicate protection';
END
$verify$;

ROLLBACK;
