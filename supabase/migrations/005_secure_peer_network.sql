-- ============================================================
-- GYANSETU: SECURE PEER NETWORK FUNCTIONS
-- Migration: 005_secure_peer_network.sql
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. SEND PEER CONNECTION REQUEST
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.send_peer_request(
    p_peer_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_actor_name text;
    v_peer_name text;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_peer_id IS NULL OR p_peer_id = v_actor THEN
        RAISE EXCEPTION 'Invalid peer';
    END IF;

    SELECT full_name
    INTO v_actor_name
    FROM public.profiles
    WHERE id = v_actor;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Your profile was not found';
    END IF;

    SELECT full_name
    INTO v_peer_name
    FROM public.profiles
    WHERE id = p_peer_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peer profile not found';
    END IF;

    -- Lock both profiles in a consistent order to serialize
    -- simultaneous requests involving the same pair.
    PERFORM id
    FROM public.profiles
    WHERE id IN (v_actor, p_peer_id)
    ORDER BY id
    FOR UPDATE;

    IF EXISTS (
        SELECT 1
        FROM public.peer_connections
        WHERE (
            (user_id = v_actor AND peer_id = p_peer_id)
            OR
            (user_id = p_peer_id AND peer_id = v_actor)
        )
        AND status = 'accepted'
    ) THEN
        RETURN jsonb_build_object(
            'success', true,
            'status', 'already_connected'
        );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.peer_connections
        WHERE user_id = v_actor
          AND peer_id = p_peer_id
          AND status = 'pending'
          AND requested_by = p_peer_id
    ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'status', 'incoming_request_exists'
        );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.peer_connections
        WHERE user_id = v_actor
          AND peer_id = p_peer_id
          AND status = 'pending'
          AND requested_by = v_actor
    ) THEN
        RETURN jsonb_build_object(
            'success', true,
            'status', 'already_pending'
        );
    END IF;

    -- Allow a fresh request after an earlier rejection.
    DELETE FROM public.peer_connections
    WHERE (user_id = v_actor AND peer_id = p_peer_id)
       OR (user_id = p_peer_id AND peer_id = v_actor);

    -- Store both directional rows, preserving the existing
    -- frontend's user_id-based connection synchronization.
    INSERT INTO public.peer_connections (
        user_id, peer_id, peer_name, status, requested_by
    )
    VALUES
        (v_actor, p_peer_id, COALESCE(v_peer_name, 'Campus peer'),
         'pending', v_actor),
        (p_peer_id, v_actor, COALESCE(v_actor_name, 'Campus peer'),
         'pending', v_actor);

    INSERT INTO public.peer_notifications (
        recipient_id,
        sender_id,
        type,
        icon,
        title,
        description,
        action_label,
        action_url,
        secondary_action_label,
        secondary_action_url
    )
    VALUES (
        p_peer_id,
        v_actor,
        'network',
        '🤝',
        'New Connection Request',
        COALESCE(v_actor_name, 'A campus peer') || ' wants to connect with you.',
        'View Request',
        'peers.html',
        '',
        ''
    );

    RETURN jsonb_build_object(
        'success', true,
        'status', 'pending'
    );
END;
$$;


-- ------------------------------------------------------------
-- 2. ACCEPT OR REJECT A PEER REQUEST
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.respond_peer_request(
    p_requester_id uuid,
    p_decision text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid := auth.uid();
    v_actor_name text;
    v_requester_name text;
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_requester_id IS NULL OR p_requester_id = v_actor THEN
        RAISE EXCEPTION 'Invalid requester';
    END IF;

    IF p_decision IS NULL
       OR p_decision NOT IN ('accepted', 'rejected') THEN
        RAISE EXCEPTION 'Decision must be accepted or rejected';
    END IF;

    PERFORM id
    FROM public.profiles
    WHERE id IN (v_actor, p_requester_id)
    ORDER BY id
    FOR UPDATE;

    SELECT full_name
    INTO v_actor_name
    FROM public.profiles
    WHERE id = v_actor;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Your profile was not found';
    END IF;

    SELECT full_name
    INTO v_requester_name
    FROM public.profiles
    WHERE id = p_requester_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Requester profile not found';
    END IF;

    -- Only the intended recipient can respond to a pending request.
    PERFORM 1
    FROM public.peer_connections
    WHERE user_id = v_actor
      AND peer_id = p_requester_id
      AND requested_by = p_requester_id
      AND status = 'pending'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Pending connection request not found';
    END IF;

    IF p_decision = 'accepted' THEN
        UPDATE public.peer_connections
        SET status = 'accepted'
        WHERE (user_id = v_actor AND peer_id = p_requester_id)
           OR (user_id = p_requester_id AND peer_id = v_actor);

        -- Ensure both directional records exist.
        INSERT INTO public.peer_connections (
            user_id, peer_id, peer_name, status, requested_by
        )
        VALUES
            (v_actor, p_requester_id,
             COALESCE(v_requester_name, 'Campus peer'),
             'accepted', p_requester_id),
            (p_requester_id, v_actor,
             COALESCE(v_actor_name, 'Campus peer'),
             'accepted', p_requester_id)
        ON CONFLICT (user_id, peer_id)
        DO UPDATE SET
            peer_name = EXCLUDED.peer_name,
            status = 'accepted',
            requested_by = EXCLUDED.requested_by;

        INSERT INTO public.peer_notifications (
            recipient_id,
            sender_id,
            type,
            icon,
            title,
            description,
            action_label,
            action_url
        )
        VALUES (
            p_requester_id,
            v_actor,
            'network',
            '🤝',
            'Connection Request Accepted',
            COALESCE(v_actor_name, 'A campus peer') ||
                ' accepted your connection request.',
            'Open Peer Network',
            'peers.html'
        );

    ELSE
        DELETE FROM public.peer_connections
        WHERE (user_id = v_actor AND peer_id = p_requester_id)
           OR (user_id = p_requester_id AND peer_id = v_actor);

        INSERT INTO public.peer_notifications (
            recipient_id,
            sender_id,
            type,
            icon,
            title,
            description,
            action_label,
            action_url
        )
        VALUES (
            p_requester_id,
            v_actor,
            'network',
            '🔔',
            'Connection Request Declined',
            COALESCE(v_actor_name, 'A campus peer') ||
                ' declined your connection request.',
            'Open Peer Network',
            'peers.html'
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'status', p_decision
    );
END;
$$;


-- ------------------------------------------------------------
-- 3. DISCONNECT FROM AN ACCEPTED PEER
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.remove_peer_connection(
    p_peer_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid := auth.uid();
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_peer_id IS NULL OR p_peer_id = v_actor THEN
        RAISE EXCEPTION 'Invalid peer';
    END IF;

    PERFORM id
    FROM public.profiles
    WHERE id IN (v_actor, p_peer_id)
    ORDER BY id
    FOR UPDATE;

    IF NOT EXISTS (
        SELECT 1
        FROM public.peer_connections
        WHERE (
            (user_id = v_actor AND peer_id = p_peer_id)
            OR
            (user_id = p_peer_id AND peer_id = v_actor)
        )
        AND status = 'accepted'
    ) THEN
        RAISE EXCEPTION 'Accepted connection not found';
    END IF;

    DELETE FROM public.peer_connections
    WHERE (user_id = v_actor AND peer_id = p_peer_id)
       OR (user_id = p_peer_id AND peer_id = v_actor);

    RETURN jsonb_build_object(
        'success', true,
        'status', 'removed'
    );
END;
$$;


-- ------------------------------------------------------------
-- 4. FUNCTION EXECUTION PERMISSIONS
-- ------------------------------------------------------------

REVOKE ALL ON FUNCTION public.send_peer_request(uuid)
    FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.respond_peer_request(uuid, text)
    FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.remove_peer_connection(uuid)
    FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.send_peer_request(uuid)
    TO authenticated;

GRANT EXECUTE ON FUNCTION public.respond_peer_request(uuid, text)
    TO authenticated;

GRANT EXECUTE ON FUNCTION public.remove_peer_connection(uuid)
    TO authenticated;

COMMIT;
