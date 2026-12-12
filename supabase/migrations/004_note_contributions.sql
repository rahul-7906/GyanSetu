-- ============================================================
-- 1. STUDENT NOTE CONTRIBUTIONS
-- ============================================================
BEGIN;
CREATE TABLE IF NOT EXISTS public.note_contributions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    author_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    subject text NOT NULL
        CHECK (char_length(trim(subject)) BETWEEN 2 AND 100),

    title text NOT NULL
        CHECK (char_length(trim(title)) BETWEEN 5 AND 160),

    content text NOT NULL
        CHECK (char_length(trim(content)) BETWEEN 15 AND 20000),

    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),

    reviewed_by uuid
        REFERENCES public.profiles(id),

    reviewed_at timestamptz,
    rejection_reason text,

    created_at timestamptz NOT NULL DEFAULT now(),

    CHECK (
        (status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
        OR
        (status IN ('approved', 'rejected')
            AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_note_contributions_author
    ON public.note_contributions(author_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_note_contributions_status
    ON public.note_contributions(status, created_at);


-- ============================================================
-- 2. ROW LEVEL SECURITY
-- ============================================================

ALTER TABLE public.note_contributions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.note_contributions FROM anon, authenticated;

-- Authors can view their own submissions.
-- All authenticated users can view approved notes.

DROP POLICY IF EXISTS "Users can view own or approved notes"
ON public.note_contributions;

CREATE POLICY "Users can view own or approved notes"
ON public.note_contributions
FOR SELECT TO authenticated
USING (
    author_id = (SELECT auth.uid())
    OR status = 'approved'
);

GRANT SELECT ON public.note_contributions TO authenticated;

-- ============================================================
-- 3. SECURE NOTE SUBMISSION
-- ============================================================

CREATE OR REPLACE FUNCTION public.submit_note_contribution(
    p_subject text,
    p_title text,
    p_content text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_author_id uuid;
    v_note_id uuid;
BEGIN
    v_author_id := auth.uid();

    IF v_author_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_subject IS NULL
       OR char_length(trim(p_subject)) NOT BETWEEN 2 AND 100 THEN
        RAISE EXCEPTION 'Subject must contain 2 to 100 characters';
    END IF;

    IF p_title IS NULL
       OR char_length(trim(p_title)) NOT BETWEEN 5 AND 160 THEN
        RAISE EXCEPTION 'Title must contain 5 to 160 characters';
    END IF;

    IF p_content IS NULL
       OR char_length(trim(p_content)) NOT BETWEEN 15 AND 20000 THEN
        RAISE EXCEPTION 'Content must contain 15 to 20000 characters';
    END IF;

    INSERT INTO public.note_contributions (
        author_id,
        subject,
        title,
        content
    )
    VALUES (
        v_author_id,
        trim(p_subject),
        trim(p_title),
        trim(p_content)
    )
    RETURNING id INTO v_note_id;

    RETURN v_note_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_note_contribution(text, text, text)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.submit_note_contribution(text, text, text)
TO authenticated;


-- ============================================================
-- 4. ADMIN-ONLY PENDING NOTE QUEUE
-- ============================================================

CREATE OR REPLACE FUNCTION public.list_pending_note_contributions()
RETURNS TABLE (
    contribution_id uuid,
    author_id uuid,
    author_name text,
    subject text,
    title text,
    content text,
    submitted_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.profiles AS p
        WHERE p.id = auth.uid()
          AND p.role = 'admin'
    ) THEN
        RAISE EXCEPTION 'Administrator access required';
    END IF;

    RETURN QUERY
    SELECT
        nc.id,
        nc.author_id,
        p.full_name,
        nc.subject,
        nc.title,
        nc.content,
        nc.created_at
    FROM public.note_contributions AS nc
    LEFT JOIN public.profiles AS p
        ON p.id = nc.author_id
    WHERE nc.status = 'pending'
    ORDER BY nc.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.list_pending_note_contributions()
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.list_pending_note_contributions()
TO authenticated;


-- ============================================================
-- 5. ADMIN REVIEW AND ATOMIC REWARDS
-- ============================================================

CREATE OR REPLACE FUNCTION public.review_note_contribution(
    p_contribution_id uuid,
    p_decision text,
    p_rejection_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_reviewer_id uuid;
    v_author_id uuid;
    v_title text;
    v_status text;
    v_credits integer;
    v_rr integer;
    v_highest_rr integer;
    v_total_earned integer;
    v_new_credits integer;
    v_new_rr integer;
BEGIN
    v_reviewer_id := auth.uid();

    IF v_reviewer_id IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.profiles AS p
        WHERE p.id = v_reviewer_id
          AND p.role = 'admin'
    ) THEN
        RAISE EXCEPTION 'Administrator access required';
    END IF;

IF p_decision IS NULL
   OR p_decision NOT IN ('approve', 'reject') THEN
        RAISE EXCEPTION 'Decision must be approve or reject';
    END IF;

    SELECT nc.author_id, nc.title, nc.status
    INTO v_author_id, v_title, v_status
    FROM public.note_contributions AS nc
    WHERE nc.id = p_contribution_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Note contribution not found';
    END IF;

    IF v_status <> 'pending' THEN
        RAISE EXCEPTION 'This contribution has already been reviewed';
    END IF;

    IF v_author_id = v_reviewer_id THEN
        RAISE EXCEPTION 'Administrators cannot review their own contributions';
    END IF;

    IF p_decision = 'reject' THEN
        UPDATE public.note_contributions
        SET status = 'rejected',
            reviewed_by = v_reviewer_id,
            reviewed_at = now(),
            rejection_reason = NULLIF(trim(p_rejection_reason), '')
        WHERE id = p_contribution_id;

        RETURN jsonb_build_object(
            'success', true,
            'status', 'rejected',
            'contribution_id', p_contribution_id
        );
    END IF;
SELECT p.credits, p.rr, p.highest_rr, p.total_earned
INTO v_credits, v_rr, v_highest_rr, v_total_earned
    FROM public.profiles AS p
    WHERE p.id = v_author_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Author profile not found';
    END IF;

IF v_credits > 2147483637
   OR v_rr > 2147483637
   OR v_total_earned > 2147483637 THEN
    RAISE EXCEPTION 'Reward balance limit reached';
END IF;
    v_new_credits := v_credits + 10;
    v_new_rr := v_rr + 10;

    UPDATE public.profiles
    SET credits = v_new_credits,
        total_earned = total_earned + 10,
        rr = v_new_rr,
        highest_rr = GREATEST(v_highest_rr, v_new_rr)
    WHERE id = v_author_id;

    INSERT INTO public.credit_ledger (
        user_id, amount, type, reason,
        reference_type, reference_id,
        status, balance_after, idempotency_key
    )
    VALUES (
        v_author_id, 10, 'credit',
        'Approved note contribution: ' || v_title,
        'NOTE_CONTRIBUTION', p_contribution_id::text,
        'completed', v_new_credits,
        'NOTE:SUBMISSION:CREDIT:' || p_contribution_id::text
    );

    INSERT INTO public.rr_ledger (
        user_id, amount, previous_rr, new_rr,
        reason, reference_type, reference_id,
        idempotency_key, status
    )
    VALUES (
        v_author_id, 10, v_rr, v_new_rr,
        'Approved note contribution: ' || v_title,
        'NOTE_CONTRIBUTION', p_contribution_id::text,
        'NOTE:SUBMISSION:RR:' || p_contribution_id::text,
        'completed'
    );

    UPDATE public.note_contributions
    SET status = 'approved',
        reviewed_by = v_reviewer_id,
        reviewed_at = now(),
        rejection_reason = NULL
    WHERE id = p_contribution_id;

    RETURN jsonb_build_object(
        'success', true,
        'status', 'approved',
        'contribution_id', p_contribution_id,
        'credits_awarded', 10,
        'rr_awarded', 10
    );
END;
$$;

REVOKE ALL ON FUNCTION public.review_note_contribution(uuid, text, text)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.review_note_contribution(uuid, text, text)
TO authenticated;

COMMIT;
