
-- ============================================================
-- GyanSetu: Secure Session Credit Release
-- Migration: 001_secure_backend.sql
-- ============================================================

BEGIN;

-- Ensure required columns exist.
ALTER TABLE public.sessions
    ADD COLUMN IF NOT EXISTS credits_released boolean DEFAULT false,
    ADD COLUMN IF NOT EXISTS completed_at timestamptz,
    ADD COLUMN IF NOT EXISTS dispute_status text,
    ADD COLUMN IF NOT EXISTS satisfaction text;

ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS credits integer DEFAULT 100,
    ADD COLUMN IF NOT EXISTS total_spent integer DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_earned integer DEFAULT 0,
    ADD COLUMN IF NOT EXISTS xp integer DEFAULT 50;

ALTER TABLE public.credit_ledger
    ADD COLUMN IF NOT EXISTS balance_after integer,
    ADD COLUMN IF NOT EXISTS reference_id text,
    ADD COLUMN IF NOT EXISTS idempotency_key text;

-- Remove direct execution rights from public and anonymous users.
-- The function will be granted to authenticated users only.
CREATE OR REPLACE FUNCTION public.release_session_credits(
    p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_user_id uuid;
    v_session public.sessions%ROWTYPE;
    v_learner_balance integer;
    v_mentor_balance integer;
    v_amount integer;
BEGIN
    -- Only authenticated users can execute this operation.
    v_user_id := auth.uid();

    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    -- Lock the session to prevent simultaneous releases.
    SELECT *
    INTO v_session
    FROM public.sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found.';
    END IF;

    -- Only the assigned mentor can release the credits.
    IF v_session.mentor_id IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'Only the assigned mentor can complete this session.';
    END IF;

    -- Verify the session is ready for completion.
    IF v_session.status <> 'awaiting_completion' THEN
        RAISE EXCEPTION 'Session is not awaiting completion.';
    END IF;

    IF COALESCE(v_session.credits_released, false) THEN
        RAISE EXCEPTION 'Credits have already been released.';
    END IF;

    IF v_session.dispute_status = 'pending_review' THEN
        RAISE EXCEPTION 'Credits cannot be released while a dispute is under review.';
    END IF;

    IF v_session.learner_id IS NULL
       OR v_session.mentor_id IS NULL
       OR v_session.learner_id = v_session.mentor_id THEN
        RAISE EXCEPTION 'Invalid session participants.';
    END IF;

    v_amount := v_session.credits_offered;

    IF v_amount IS NULL OR v_amount <= 0 THEN
        RAISE EXCEPTION 'Invalid credit amount.';
    END IF;

    -- Lock both profiles in a consistent order to reduce deadlocks.
    PERFORM id
    FROM public.profiles
    WHERE id IN (v_session.learner_id, v_session.mentor_id)
    ORDER BY id
    FOR UPDATE;

    -- Read the locked balances.
    SELECT credits
    INTO v_learner_balance
    FROM public.profiles
    WHERE id = v_session.learner_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Learner profile not found.';
    END IF;

    SELECT credits
    INTO v_mentor_balance
    FROM public.profiles
    WHERE id = v_session.mentor_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Mentor profile not found.';
    END IF;

    v_learner_balance := COALESCE(v_learner_balance, 0);
    v_mentor_balance := COALESCE(v_mentor_balance, 0);

    IF v_learner_balance < v_amount THEN
        RAISE EXCEPTION 'Learner has insufficient credits.';
    END IF;

    -- Transfer credits atomically.
    UPDATE public.profiles
    SET credits = v_learner_balance - v_amount,
        total_spent = COALESCE(total_spent, 0) + v_amount,
        updated_at = now()
    WHERE id = v_session.learner_id;

    UPDATE public.profiles
    SET credits = v_mentor_balance + v_amount,
        total_earned = COALESCE(total_earned, 0) + v_amount,
        xp = COALESCE(xp, 0) + (v_amount * 2),
        updated_at = now()
    WHERE id = v_session.mentor_id;

    -- Record the learner's debit.
    INSERT INTO public.credit_ledger (
        user_id,
        amount,
        balance_after,
        type,
        reason,
        reference_type,
        reference_id,
        idempotency_key,
        status
    )
    VALUES (
        v_session.learner_id,
        -v_amount,
        v_learner_balance - v_amount,
        'SPEND',
        'Session credit transfer',
        'SESSION',
        p_session_id::text,
        'SESSION:SPEND:' || p_session_id::text,
        'COMPLETED'
    );

    -- Record the mentor's credit.
    INSERT INTO public.credit_ledger (
        user_id,
        amount,
        balance_after,
        type,
        reason,
        reference_type,
        reference_id,
        idempotency_key,
        status
    )
    VALUES (
        v_session.mentor_id,
        v_amount,
        v_mentor_balance + v_amount,
        'EARN',
        'Session mentorship reward',
        'SESSION',
        p_session_id::text,
        'SESSION:EARN:' || p_session_id::text,
        'COMPLETED'
    );

    -- Mark the session complete in the same transaction.
    UPDATE public.sessions
    SET status = 'complete',
        credits_released = true,
        completed_at = now(),
        updated_at = now()
    WHERE id = p_session_id;

    RETURN jsonb_build_object(
        'success', true,
        'session_id', p_session_id,
        'credits_transferred', v_amount,
        'learner_balance', v_learner_balance - v_amount,
        'mentor_balance', v_mentor_balance + v_amount
    );
END;
$$;

-- Restrict execution to authenticated users.
REVOKE ALL ON FUNCTION public.release_session_credits(uuid)
    FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.release_session_credits(uuid)
    TO authenticated;

COMMIT;
