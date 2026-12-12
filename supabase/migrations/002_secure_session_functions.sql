-- ============================================================
-- GYANSETU: SECURE SESSION FUNCTIONS
-- Migration: 002_secure_session_functions.sql
-- ============================================================

BEGIN;

-- 1. PRIVATE QUIZ ANSWER STORAGE
CREATE TABLE IF NOT EXISTS public.session_quiz_answers (
    session_id uuid PRIMARY KEY
        REFERENCES public.sessions(id) ON DELETE CASCADE,

    answers jsonb NOT NULL
        CHECK (jsonb_typeof(answers) = 'array'),

    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
-- Track whether a learner has attempted a session quiz.
CREATE TABLE IF NOT EXISTS public.session_quiz_attempts (
    session_id uuid PRIMARY KEY
        REFERENCES public.sessions(id) ON DELETE CASCADE,
    attempted_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.session_quiz_attempts ENABLE ROW LEVEL SECURITY;

-- No direct browser access.
REVOKE ALL ON public.session_quiz_attempts
FROM PUBLIC, anon, authenticated;
-- Enable row-level security
ALTER TABLE public.session_quiz_answers ENABLE ROW LEVEL SECURITY;

-- No direct browser access
REVOKE ALL ON public.session_quiz_answers FROM anon, authenticated;

-- Only database functions owned by the migration owner
-- will access this private table.
-- ============================================================
-- 2. SECURE QUIZ CREATION
-- ============================================================

CREATE OR REPLACE FUNCTION public.save_session_quiz(
    p_session_id uuid,
    p_questions jsonb,
    p_answers jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_session public.sessions%ROWTYPE;
    v_question jsonb;
    v_public_questions jsonb := '[]'::jsonb;
    v_count integer;
    v_index integer;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

   IF p_questions IS NULL
   OR p_answers IS NULL
   OR jsonb_typeof(p_questions) IS DISTINCT FROM 'array'
   OR jsonb_typeof(p_answers) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid quiz format';
END IF;

    v_count := jsonb_array_length(p_questions);

    IF v_count < 1 OR v_count > 3
       OR jsonb_array_length(p_answers) <> v_count THEN
        RAISE EXCEPTION 'Quiz must contain 1 to 3 questions';
    END IF;
    SELECT *
    INTO v_session
    FROM public.sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_session.mentor_id <> auth.uid()
       OR v_session.status <> 'active'
       OR v_session.credits_released THEN
        RAISE EXCEPTION 'Session unavailable or unauthorized';
    END IF;
      IF EXISTS (
          SELECT 1
          FROM public.session_quiz_attempts
          WHERE session_id = p_session_id
      ) THEN
          RAISE EXCEPTION 'Quiz cannot be changed after a learner has attempted it';
      END IF;
    FOR v_question IN
        SELECT value FROM jsonb_array_elements(p_questions)
    LOOP
        IF jsonb_typeof(v_question->'question') IS DISTINCT FROM 'string'
   OR nullif(btrim(v_question->>'question'), '') IS NULL
   OR jsonb_typeof(v_question->'options') IS DISTINCT FROM 'array'
   OR jsonb_array_length(v_question->'options') <> 4 THEN
    RAISE EXCEPTION 'Each question needs text and four options';
END IF;

IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_question->'options') AS opt(value)
    WHERE jsonb_typeof(opt.value) IS DISTINCT FROM 'string'
       OR nullif(btrim(opt.value #>> '{}'), '') IS NULL
) THEN
    RAISE EXCEPTION 'All four options must contain non-empty text';
END IF;

        v_public_questions := v_public_questions ||
            jsonb_build_array(
                jsonb_build_object(
                    'question', v_question->'question',
                    'options', v_question->'options'
                )
            );
    END LOOP;

    FOR v_index IN 0..v_count - 1 LOOP
        IF jsonb_typeof(p_answers -> v_index) IS DISTINCT FROM 'number'
           OR (p_answers ->> v_index) !~ '^[0-3]$' THEN
            RAISE EXCEPTION 'Invalid correct answer index';
        END IF;
    END LOOP;
    INSERT INTO public.session_quiz_answers (
        session_id, answers, updated_at
    )
    VALUES (
        p_session_id, p_answers, now()
    )
    ON CONFLICT (session_id)
    DO UPDATE SET
        answers = EXCLUDED.answers,
        updated_at = now();

    UPDATE public.sessions
    SET quiz = v_public_questions,
        quiz_passed = false,
        updated_at = now()
    WHERE id = p_session_id;

    RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.save_session_quiz(uuid, jsonb, jsonb)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.save_session_quiz(uuid, jsonb, jsonb)
TO authenticated;
-- ============================================================
-- 3. SERVER-SIDE QUIZ SUBMISSION
-- ============================================================

CREATE OR REPLACE FUNCTION public.submit_session_quiz(
    p_session_id uuid,
    p_answers jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_session public.sessions%ROWTYPE;
    v_answer_key jsonb;
    v_total integer;
    v_correct integer := 0;
    v_index integer;
    v_selected text;
    v_passed boolean;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF jsonb_typeof(p_answers) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Invalid answer format';
    END IF;

    SELECT *
    INTO v_session
    FROM public.sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_session.learner_id <> auth.uid()
       OR v_session.status <> 'active'
       OR v_session.credits_released THEN
        RAISE EXCEPTION 'Session unavailable or unauthorized';
    END IF;

        IF EXISTS (
        SELECT 1
        FROM public.session_quiz_attempts
        WHERE session_id = p_session_id
    ) THEN
        RAISE EXCEPTION 'Quiz already attempted';
    END IF;

        SELECT answers
    INTO v_answer_key
    FROM public.session_quiz_answers
    WHERE session_id = p_session_id;

    IF NOT FOUND OR v_answer_key IS NULL THEN
        RAISE EXCEPTION 'Quiz answer key not found';
    END IF;

    v_total := jsonb_array_length(v_answer_key);

    IF v_total < 1
       OR jsonb_array_length(p_answers) <> v_total THEN
        RAISE EXCEPTION 'Incorrect number of answers';
    END IF;

    FOR v_index IN 0..v_total - 1 LOOP
        IF jsonb_typeof(p_answers -> v_index) IS DISTINCT FROM 'number'
           OR (p_answers ->> v_index) !~ '^[0-3]$' THEN
            RAISE EXCEPTION 'Invalid answer selection';
        END IF;

        IF (p_answers ->> v_index)::integer =
           (v_answer_key ->> v_index)::integer THEN
            v_correct := v_correct + 1;
        END IF;
    END LOOP;

    INSERT INTO public.session_quiz_attempts (session_id)
    VALUES (p_session_id);

    v_passed := v_correct >= ((v_total + 1) / 2);
    UPDATE public.sessions
    SET quiz_passed = v_passed,
        status = CASE
            WHEN v_passed THEN 'awaiting_completion'
            ELSE 'active'
        END,
        updated_at = now()
    WHERE id = p_session_id;

    RETURN jsonb_build_object(
        'success', true,
        'correct', v_correct,
        'total', v_total,
        'passed', v_passed
    );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_session_quiz(uuid, jsonb)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.submit_session_quiz(uuid, jsonb)
TO authenticated;
-- ============================================================
-- 4. ATOMIC SESSION COMPLETION AND CREDIT RELEASE
-- ============================================================

CREATE OR REPLACE FUNCTION public.complete_session_and_release_credits(
    p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_session public.sessions%ROWTYPE;
    v_learner_balance integer;
    v_mentor_balance integer;
    v_amount integer;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    SELECT *
    INTO v_session
    FROM public.sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_session.mentor_id <> auth.uid() THEN
        RAISE EXCEPTION 'Session unavailable or unauthorized';
    END IF;

    IF v_session.learner_id = v_session.mentor_id THEN
    RAISE EXCEPTION 'Learner and mentor must be different users';
END IF;
IF v_session.status <> 'awaiting_completion'
   OR NOT v_session.quiz_passed
   OR v_session.credits_released THEN
    RAISE EXCEPTION 'Session is not eligible for credit release';
END IF;
    v_amount := v_session.credits_offered;

    -- Lock both profiles in a consistent order.
    PERFORM id
    FROM public.profiles
    WHERE id IN (v_session.learner_id, v_session.mentor_id)
    ORDER BY id
    FOR UPDATE;

    SELECT credits
    INTO v_learner_balance
    FROM public.profiles
    WHERE id = v_session.learner_id;

    SELECT credits
    INTO v_mentor_balance
    FROM public.profiles
    WHERE id = v_session.mentor_id;

    IF v_learner_balance IS NULL OR v_mentor_balance IS NULL THEN
        RAISE EXCEPTION 'Session participant profile not found';
    END IF;

    IF v_learner_balance < v_amount THEN
        RAISE EXCEPTION 'Learner has insufficient credits';
    END IF;

    -- Debit learner.
    UPDATE public.profiles
    SET credits = credits - v_amount,
        total_spent = total_spent + v_amount,
        updated_at = now()
    WHERE id = v_session.learner_id
    RETURNING credits INTO v_learner_balance;

    -- Credit mentor.
    UPDATE public.profiles
    SET credits = credits + v_amount,
        total_earned = total_earned + v_amount,
        xp = xp + (v_amount * 2),
        updated_at = now()
    WHERE id = v_session.mentor_id
    RETURNING credits INTO v_mentor_balance;

    -- Record learner debit.
    INSERT INTO public.credit_ledger (
        user_id, amount, type, reason,
        reference_type, reference_id,
        status, balance_after, idempotency_key
    )
    VALUES (
        v_session.learner_id,
        -v_amount,
        'debit',
        'Session: ' || v_session.topic,
        'SESSION',
        p_session_id::text,
        'completed',
        v_learner_balance,
        'SESSION:SPEND:' || p_session_id::text
    );

    -- Record mentor credit.
    INSERT INTO public.credit_ledger (
        user_id, amount, type, reason,
        reference_type, reference_id,
        status, balance_after, idempotency_key
    )
    VALUES (
        v_session.mentor_id,
        v_amount,
        'credit',
        'Session: ' || v_session.topic,
        'SESSION',
        p_session_id::text,
        'completed',
        v_mentor_balance,
        'SESSION:EARN:' || p_session_id::text
    );

    -- Complete the session only after both ledger entries succeed.
    UPDATE public.sessions
    SET status = 'complete',
        credits_released = true,
        completed_at = now(),
        updated_at = now()
    WHERE id = p_session_id;

    RETURN jsonb_build_object(
        'success', true,
        'session_id', p_session_id,
        'credits_transferred', v_amount
    );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_session_and_release_credits(uuid)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.complete_session_and_release_credits(uuid)
TO authenticated;


-- Securely accept a pending session request.
CREATE OR REPLACE FUNCTION public.accept_session_request(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_session public.sessions%ROWTYPE;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    UPDATE public.sessions
    SET status = 'active',
        updated_at = now()
    WHERE id = p_session_id
      AND mentor_id = auth.uid()
      AND status = 'pending'
    RETURNING * INTO v_session;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found or cannot be accepted';
    END IF;

RETURN jsonb_build_object(
    'id', v_session.id,
    'learner_name', v_session.learner_name,
    'mentor_name', v_session.mentor_name,
    'topic', v_session.topic,
    'credits_offered', v_session.credits_offered,
    'status', v_session.status,
    'credits_released', v_session.credits_released
);
END;
$$;

REVOKE ALL ON FUNCTION public.accept_session_request(uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_session_request(uuid)
TO authenticated;


-- Securely decline a pending session request.
CREATE OR REPLACE FUNCTION public.decline_session_request(p_session_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    UPDATE public.sessions
    SET status = 'declined',
        updated_at = now()
    WHERE id = p_session_id
      AND mentor_id = auth.uid()
      AND status = 'pending';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found or cannot be declined';
    END IF;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.decline_session_request(uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decline_session_request(uuid)
TO authenticated;


-- Allow only the requesting learner to cancel a pending session.
CREATE OR REPLACE FUNCTION public.cancel_session_request(p_session_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    UPDATE public.sessions
    SET status = 'cancelled',
        updated_at = now()
    WHERE id = p_session_id
      AND learner_id = auth.uid()
      AND status = 'pending';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found or cannot be cancelled';
    END IF;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_session_request(uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_session_request(uuid)
TO authenticated;


-- Record learner satisfaction after session completion.
CREATE OR REPLACE FUNCTION public.confirm_session_satisfaction(p_session_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    UPDATE public.sessions
    SET satisfaction = 5.00,
        updated_at = now()
    WHERE id = p_session_id
      AND learner_id = auth.uid()
      AND status = 'complete'
      AND credits_released = true
      AND satisfaction IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found or satisfaction cannot be recorded';
    END IF;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_session_satisfaction(uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_session_satisfaction(uuid)
TO authenticated;


-- Allow the learner to report an issue with a completed session.
CREATE OR REPLACE FUNCTION public.report_session_issue(p_session_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    UPDATE public.sessions
    SET satisfaction = 0,
        dispute_status = 'pending_review',
        updated_at = now()
    WHERE id = p_session_id
      AND learner_id = auth.uid()
      AND status = 'complete'
      AND credits_released = true
      AND satisfaction IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found or issue cannot be reported';
    END IF;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.report_session_issue(uuid)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_session_issue(uuid)
TO authenticated;


-- Allow the assigned mentor to update resources during an active session.
CREATE OR REPLACE FUNCTION public.update_session_note(
    p_session_id uuid,
    p_note text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_note IS NULL OR length(p_note) > 5000 THEN
        RAISE EXCEPTION 'Invalid session note';
    END IF;

    UPDATE public.sessions
    SET note = p_note,
        updated_at = now()
    WHERE id = p_session_id
      AND mentor_id = auth.uid()
      AND status = 'active'
      AND credits_released = false;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Session not found or note cannot be updated';
    END IF;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.update_session_note(uuid, text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_session_note(uuid, text)
TO authenticated;

-- ============================================================
-- SECURE AVAILABLE MENTOR DIRECTORY
-- ============================================================

CREATE OR REPLACE FUNCTION public.list_available_mentors()
RETURNS TABLE (
    id uuid,
    full_name text,
    department text,
    role text,
    availability text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    RETURN QUERY
    SELECT
        p.id,
        p.full_name,
        p.department,
        p.role,
        p.availability
    FROM public.profiles AS p
    WHERE p.role = 'mentor'
      AND p.id <> auth.uid()
      AND COALESCE(p.availability, 'available') NOT IN ('offline', 'busy')
    ORDER BY p.full_name;
END;
$$;

REVOKE ALL ON FUNCTION public.list_available_mentors()
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.list_available_mentors()
TO authenticated;
COMMIT;
