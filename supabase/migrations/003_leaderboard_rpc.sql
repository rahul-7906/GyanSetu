BEGIN;

-- Return public leaderboard data with scores and ranks calculated by PostgreSQL.
CREATE OR REPLACE FUNCTION public.get_leaderboard()
RETURNS TABLE (
    id uuid,
    full_name text,
    department text,
    role text,
    study_track text,
    rr integer,
    xp integer,
    streak integer,
    college text,
    city text,
    state text,
    country text,
    challenge_wins integer,
    activity_count integer,
    leaderboard_score bigint,
    global_rank bigint,
    college_rank bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    RETURN QUERY
    WITH scored AS (
        SELECT
            p.id,
            p.full_name,
            p.department,
            p.role,
            p.study_track,
            p.rr,
            p.xp,
            p.streak,
            p.college,
            p.city,
            p.state,
            p.country,
            p.challenge_wins,
            p.activity_count,
            ROUND(
                GREATEST(0, p.rr)::numeric
                + GREATEST(0, p.challenge_wins)::numeric * 25
                + GREATEST(0, p.activity_count)::numeric * 5
                + GREATEST(0, p.xp)::numeric / 10

            )::bigint AS leaderboard_score
        FROM public.profiles AS p
        WHERE p.role IN ('learner', 'mentor')
    ),
    ranked AS (
        SELECT
            s.*,
            ROW_NUMBER() OVER (
                ORDER BY s.leaderboard_score DESC, s.id ASC
            ) AS global_rank,
            CASE
                WHEN NULLIF(BTRIM(s.college), '') IS NULL THEN NULL
                ELSE ROW_NUMBER() OVER (
                    PARTITION BY LOWER(BTRIM(s.college))
                    ORDER BY s.leaderboard_score DESC, s.id ASC
                )
            END AS college_rank
        FROM scored AS s
    )
    SELECT
        r.id,
        r.full_name,
        r.department,
        r.role,
        r.study_track,
        r.rr,
        r.xp,
        r.streak,
        r.college,
        r.city,
        r.state,
        r.country,
        r.challenge_wins,
        r.activity_count,
        r.leaderboard_score,
        r.global_rank,
        r.college_rank
    FROM ranked AS r
    ORDER BY r.global_rank;
END;
$$;

REVOKE ALL ON FUNCTION public.get_leaderboard()
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.get_leaderboard()
TO authenticated;

COMMIT;
