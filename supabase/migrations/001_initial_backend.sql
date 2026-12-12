
-- ============================================================
-- GyanSetu Backend
-- Migration: 001_initial_backend.sql
-- Purpose: Secure database foundation
-- ============================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Further backend tables and security policies will follow.

-- ============================================================
-- 1. USER PROFILES
-- ============================================================

CREATE TABLE IF NOT EXISTS public.profiles (
    id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email text,
    full_name text NOT NULL DEFAULT '',
    department text DEFAULT 'General',
    year text DEFAULT '3rd Year',
    role text NOT NULL DEFAULT 'learner'
        CHECK (role IN ('learner', 'mentor', 'admin')),
    study_track text DEFAULT 'btech-cse',

    credits integer NOT NULL DEFAULT 100 CHECK (credits >= 0),
    xp integer NOT NULL DEFAULT 50 CHECK (xp >= 0),
    streak integer NOT NULL DEFAULT 1 CHECK (streak >= 0),
    activity_count integer NOT NULL DEFAULT 0,
    last_activity_at timestamptz,

    rr integer NOT NULL DEFAULT 1000,
    highest_rr integer NOT NULL DEFAULT 1000,
    rank_protection_count integer NOT NULL DEFAULT 0,
    challenge_wins integer NOT NULL DEFAULT 0,

    total_earned integer NOT NULL DEFAULT 0,
    total_spent integer NOT NULL DEFAULT 0,
    pending_credits integer NOT NULL DEFAULT 0,

    rating numeric(3,2) DEFAULT 5.00,
    sessions_count integer NOT NULL DEFAULT 0,
    topics text[] DEFAULT ARRAY['DSA', 'Web Dev']::text[],
    languages text[] DEFAULT ARRAY['English', 'Hindi']::text[],
    availability text DEFAULT 'available',
    bio text DEFAULT 'GyanSetu Member',

    country text,
    state text,
    city text,
    college text,

    welcome_bonus_given boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 2. AUTOMATIC PROFILE CREATION ON SIGNUP
-- ============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.profiles (
        id,
        email,
        full_name,
        department,
        study_track,
        role
    )
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(
            NULLIF(NEW.raw_user_meta_data ->> 'full_name', ''),
            ''
        ),
        COALESCE(
            NULLIF(NEW.raw_user_meta_data ->> 'department', ''),
            'General'
        ),
        COALESCE(
            NULLIF(NEW.raw_user_meta_data ->> 'study_track', ''),
            'btech-cse'
        ),
        'learner'
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;

CREATE TRIGGER on_auth_user_created
AFTER INSERT ON auth.users
FOR EACH ROW
EXECUTE FUNCTION public.handle_new_user();

REVOKE ALL ON FUNCTION public.handle_new_user()
FROM PUBLIC, anon, authenticated;

-- ============================================================
-- 3. LEARNING SESSIONS
-- ============================================================

CREATE TABLE IF NOT EXISTS public.sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    learner_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    mentor_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    learner_name text NOT NULL DEFAULT '',
    mentor_name text NOT NULL DEFAULT '',
    topic text NOT NULL,
    credits_offered integer NOT NULL
        CHECK (credits_offered > 0),

    note text DEFAULT '',

    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN (
            'pending',
            'active',
            'awaiting_completion',
            'complete',
            'completed',
            'cancelled',
            'declined'
        )),

    quiz jsonb NOT NULL DEFAULT '[]'::jsonb,
    quiz_passed boolean NOT NULL DEFAULT false,

    satisfaction numeric(3,2),
    dispute_status text DEFAULT 'none',
    credits_released boolean NOT NULL DEFAULT false,

    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);
-- Populate session names from trusted profile records.
CREATE OR REPLACE FUNCTION public.set_session_request_names()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.learner_id IS DISTINCT FROM (SELECT auth.uid()) THEN
        RAISE EXCEPTION 'Invalid learner identity';
    END IF;

    SELECT learner.full_name, mentor.full_name
    INTO NEW.learner_name, NEW.mentor_name
    FROM public.profiles AS learner
    JOIN public.profiles AS mentor
        ON mentor.id = NEW.mentor_id
    WHERE learner.id = NEW.learner_id
      AND mentor.role = 'mentor';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid learner or mentor';
    END IF;

    NEW.status := 'pending';
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS set_session_request_names_trigger
ON public.sessions;

CREATE TRIGGER set_session_request_names_trigger
BEFORE INSERT ON public.sessions
FOR EACH ROW
EXECUTE FUNCTION public.set_session_request_names();

REVOKE ALL ON FUNCTION public.set_session_request_names()
FROM PUBLIC, anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_sessions_learner
    ON public.sessions(learner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_mentor
    ON public.sessions(mentor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_status
    ON public.sessions(status);

-- ============================================================
-- 4. CREDIT TRANSACTION LEDGER
-- ============================================================

CREATE TABLE IF NOT EXISTS public.credit_ledger (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    amount integer NOT NULL CHECK (amount <> 0),

    type text NOT NULL
        CHECK (type IN (
            'credit',
            'debit',
            'bonus',
            'refund',
            'adjustment'
        )),

    reason text NOT NULL DEFAULT '',
    reference_type text,
    reference_id text,

    status text NOT NULL DEFAULT 'completed'
        CHECK (status IN (
            'pending',
            'completed',
            'failed',
            'reversed'
        )),

    balance_after integer CHECK (balance_after >= 0),
    idempotency_key text UNIQUE,

    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_user
    ON public.credit_ledger(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_reference
    ON public.credit_ledger(reference_type, reference_id);

-- ============================================================
-- 5. RANKING RATING (RR) LEDGER
-- ============================================================

CREATE TABLE IF NOT EXISTS public.rr_ledger (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    amount integer NOT NULL,
    previous_rr integer NOT NULL CHECK (previous_rr >= 0),
    new_rr integer NOT NULL CHECK (new_rr >= 0),

    reason text NOT NULL,
    reference_type text,
    reference_id text,
    idempotency_key text UNIQUE,

    status text NOT NULL DEFAULT 'completed'
        CHECK (status IN ('pending', 'completed', 'failed')),

    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rr_ledger_user
    ON public.rr_ledger(user_id, created_at DESC);

-- ============================================================
-- 6. PEER CONNECTIONS
-- ============================================================

CREATE TABLE IF NOT EXISTS public.peer_connections (
    user_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    peer_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    peer_name text DEFAULT '',
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'rejected')),

    requested_by uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    created_at timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (user_id, peer_id),
    CHECK (user_id <> peer_id)
);

CREATE INDEX IF NOT EXISTS idx_peer_connections_peer
    ON public.peer_connections(peer_id, status);


-- ============================================================
-- 7. PEER NOTIFICATIONS
-- ============================================================

CREATE TABLE IF NOT EXISTS public.peer_notifications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    recipient_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    sender_id uuid
        REFERENCES public.profiles(id) ON DELETE SET NULL,

    type text DEFAULT 'network',
    icon text DEFAULT '🔔',
    title text NOT NULL,
    description text NOT NULL,

    action_label text DEFAULT '',
    action_url text DEFAULT '',
    secondary_action_label text DEFAULT '',
    secondary_action_url text DEFAULT '',

    is_read boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_peer_notifications_recipient
    ON public.peer_notifications(recipient_id, created_at DESC);

-- ============================================================
-- 8. COLLABORATIVE ROOM STATE
-- ============================================================

CREATE TABLE IF NOT EXISTS public.room_state (
    room_id text PRIMARY KEY,
    code text DEFAULT '',
    lang text DEFAULT 'javascript',
    canvas text DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now()
);


-- ============================================================
-- 9. PUSH NOTIFICATION SUBSCRIPTIONS
-- ============================================================

CREATE TABLE IF NOT EXISTS public.push_subscriptions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    user_id uuid NOT NULL
        REFERENCES public.profiles(id) ON DELETE CASCADE,

    endpoint text NOT NULL UNIQUE,
    subscription jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
    ON public.push_subscriptions(user_id);


-- ============================================================
-- 10. EDUCATIONAL CONTENT RESOURCES
-- ============================================================

CREATE TABLE IF NOT EXISTS public.content_resources (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    title text NOT NULL,
    description text DEFAULT '',
    source_url text NOT NULL,
    normalized_url text NOT NULL UNIQUE,
    provider text NOT NULL,

    track text NOT NULL DEFAULT 'btech-cse',
    subject text NOT NULL DEFAULT 'General',
    topic text DEFAULT '',
    content_type text NOT NULL DEFAULT 'article',

    thumbnail_url text DEFAULT '',
    license text DEFAULT '',
    external_id text DEFAULT '',
    content_hash text DEFAULT '',

    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'published', 'rejected')),

    published_at timestamptz,
    imported_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_content_resources_track
    ON public.content_resources(track, subject, status);

CREATE INDEX IF NOT EXISTS idx_content_resources_provider
    ON public.content_resources(provider, status);

-- ============================================================
-- 11. ENABLE ROW LEVEL SECURITY
-- ============================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rr_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.peer_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.peer_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_resources ENABLE ROW LEVEL SECURITY;


-- ============================================================
-- 12. REMOVE DEFAULT CLIENT ACCESS
-- ============================================================

REVOKE ALL ON public.profiles FROM anon, authenticated;
REVOKE ALL ON public.sessions FROM anon, authenticated;
REVOKE ALL ON public.credit_ledger FROM anon, authenticated;
REVOKE ALL ON public.rr_ledger FROM anon, authenticated;
REVOKE ALL ON public.peer_connections FROM anon, authenticated;
REVOKE ALL ON public.peer_notifications FROM anon, authenticated;
REVOKE ALL ON public.room_state FROM anon, authenticated;
REVOKE ALL ON public.push_subscriptions FROM anon, authenticated;
REVOKE ALL ON public.content_resources FROM anon, authenticated;

-- ============================================================
-- LEGACY POLICY CLEANUP
-- Remove permissive policies from the older bootstrap script.
-- Preserve all existing tables and data.
-- ============================================================

DROP POLICY IF EXISTS "Public profiles read" ON public.profiles;
DROP POLICY IF EXISTS "Public profiles insert" ON public.profiles;
DROP POLICY IF EXISTS "Public profiles update" ON public.profiles;

DROP POLICY IF EXISTS "Public sessions all" ON public.sessions;
DROP POLICY IF EXISTS "Public credit_ledger all" ON public.credit_ledger;
DROP POLICY IF EXISTS "Public room_state all" ON public.room_state;
DROP POLICY IF EXISTS "Public peer_connections all" ON public.peer_connections;
DROP POLICY IF EXISTS "Public peer_notifications all" ON public.peer_notifications;
DROP POLICY IF EXISTS "Public push_subscriptions all" ON public.push_subscriptions;

-- Legacy tables may not exist in every installation.
DO $$
BEGIN
    IF to_regclass('public.credits') IS NOT NULL THEN
        EXECUTE 'DROP POLICY IF EXISTS "Public credits all" ON public.credits';
    END IF;

    IF to_regclass('public.credit_log') IS NOT NULL THEN
        EXECUTE 'DROP POLICY IF EXISTS "Public credit_log all" ON public.credit_log';
    END IF;
END;
$$;
-- ============================================================
-- 13. PROFILE ACCESS
-- ============================================================

DROP POLICY IF EXISTS "Authenticated users can view profiles" ON public.profiles;
CREATE POLICY "Authenticated users can view profiles"
ON public.profiles
FOR SELECT TO authenticated
USING (id = (SELECT auth.uid()));
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
CREATE POLICY "Users can update their own profile"
ON public.profiles
FOR UPDATE TO authenticated
USING (id = (SELECT auth.uid()))
WITH CHECK (id = (SELECT auth.uid()));

GRANT SELECT ON public.profiles TO authenticated;

GRANT UPDATE (
    full_name,
    department,
    year,
    study_track,
    topics,
    languages,
    availability,
    bio,
    country,
    state,
    city,
    college
) ON public.profiles TO authenticated;


-- ============================================================

-- Public profile view: exposes only safe discovery fields
CREATE OR REPLACE VIEW public.public_profiles
WITH (security_barrier = true)
AS
SELECT
    id,
    full_name,
    department,
    year,
    topics,
    languages,
    availability,
    bio,
    country,
    state,
    city,
    college,
    rating,
    sessions_count
FROM public.profiles;

GRANT SELECT ON public.public_profiles TO authenticated;
-- Validate session requests using trusted database values.
CREATE OR REPLACE FUNCTION public.can_create_session(
    p_mentor_id uuid,
    p_credits_offered integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles AS learner
        JOIN public.profiles AS mentor
            ON mentor.id = p_mentor_id
        WHERE learner.id = (SELECT auth.uid())
          AND learner.id <> mentor.id
          AND mentor.role = 'mentor'
          AND learner.credits >= p_credits_offered
    );
$$;

REVOKE ALL ON FUNCTION public.can_create_session(uuid, integer)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.can_create_session(uuid, integer)
TO authenticated;
-- 14. SESSION ACCESS
-- ============================================================

DROP POLICY IF EXISTS "Participants can view their sessions" ON public.sessions;
CREATE POLICY "Participants can view their sessions"
ON public.sessions
FOR SELECT TO authenticated
USING (
    learner_id = (SELECT auth.uid())
    OR mentor_id = (SELECT auth.uid())
);

DROP POLICY IF EXISTS "Learners can create session requests" ON public.sessions;
CREATE POLICY "Learners can create session requests"
ON public.sessions
FOR INSERT TO authenticated
WITH CHECK (
    learner_id = (SELECT auth.uid())
    AND public.can_create_session(mentor_id, credits_offered)
    AND status = 'pending'
    AND credits_released = false
);

GRANT SELECT ON public.sessions TO authenticated;

GRANT INSERT (
    learner_id,
    mentor_id,
    topic,
    credits_offered,
    note
) ON public.sessions TO authenticated;

-- ============================================================
-- 15. PRIVATE TRANSACTION HISTORY
-- ============================================================

DROP POLICY IF EXISTS "Users can view their own credit history" ON public.credit_ledger;
CREATE POLICY "Users can view their own credit history"
ON public.credit_ledger
FOR SELECT TO authenticated
USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can view their own RR history" ON public.rr_ledger;
CREATE POLICY "Users can view their own RR history"
ON public.rr_ledger
FOR SELECT TO authenticated
USING (user_id = (SELECT auth.uid()));

GRANT SELECT ON public.credit_ledger TO authenticated;
GRANT SELECT ON public.rr_ledger TO authenticated;


-- ============================================================
-- 16. PEER CONNECTION ACCESS
-- ============================================================

DROP POLICY IF EXISTS "Users can view their own peer connections" ON public.peer_connections;
CREATE POLICY "Users can view their own peer connections"
ON public.peer_connections
FOR SELECT TO authenticated
USING (
    user_id = (SELECT auth.uid())
    OR peer_id = (SELECT auth.uid())
);

GRANT SELECT ON public.peer_connections TO authenticated;


-- ============================================================
-- 17. NOTIFICATION ACCESS
-- ============================================================

DROP POLICY IF EXISTS "Users can view their own notifications" ON public.peer_notifications;
CREATE POLICY "Users can view their own notifications"
ON public.peer_notifications
FOR SELECT TO authenticated
USING (recipient_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can mark their own notifications read" ON public.peer_notifications;
CREATE POLICY "Users can mark their own notifications read"
ON public.peer_notifications
FOR UPDATE TO authenticated
USING (recipient_id = (SELECT auth.uid()))
WITH CHECK (recipient_id = (SELECT auth.uid()));

GRANT SELECT ON public.peer_notifications TO authenticated;
GRANT UPDATE (is_read) ON public.peer_notifications TO authenticated;


-- ============================================================
-- 18. PUSH SUBSCRIPTION ACCESS
-- ============================================================

DROP POLICY IF EXISTS "Users manage their own push subscriptions" ON public.push_subscriptions;
CREATE POLICY "Users manage their own push subscriptions"
ON public.push_subscriptions
FOR ALL TO authenticated
USING (user_id = (SELECT auth.uid()))
WITH CHECK (user_id = (SELECT auth.uid()));

GRANT SELECT, INSERT, UPDATE, DELETE
ON public.push_subscriptions TO authenticated;

GRANT USAGE, SELECT
ON SEQUENCE public.push_subscriptions_id_seq
TO authenticated;


-- ============================================================
-- 19. PUBLISHED CONTENT ACCESS
-- ============================================================

DROP POLICY IF EXISTS "Anyone can view published resources" ON public.content_resources;
CREATE POLICY "Anyone can view published resources"
ON public.content_resources
FOR SELECT TO anon, authenticated
USING (status = 'published');

GRANT SELECT ON public.content_resources TO anon, authenticated;


-- ============================================================
-- 20. RESTRICT ROOM ACCESS UNTIL MEMBERSHIP IS IMPLEMENTED
-- ============================================================

-- No client policies or grants are provided for room_state yet.
-- Access will be implemented through secure session-based functions.

COMMIT;
