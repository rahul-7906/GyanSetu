# GyanSetu — Supabase Setup Guide

## Current database setup

For a fresh Supabase project, use the version-controlled migrations
in the following order:

1. `supabase/migrations/001_initial_backend.sql`
2. `supabase/migrations/002_secure_session_functions.sql`
3. `supabase/migrations/003_leaderboard_rpc.sql`
4. `supabase/migrations/004_note_contributions.sql`

Open the Supabase SQL Editor and execute each migration in order.
Wait for each migration to complete successfully before running the next.

## Important precautions

- Back up an existing database before applying migrations.
- Do not assume these migrations are safe to apply over an existing
  database without checking its schema and policies first.
- Do not execute obsolete SQL instructions from older versions of this guide.
- Do not disable email confirmation solely to bypass signup problems.
- Never expose the Supabase service-role key in frontend code.
- Do not create permissive public-write policies for profiles,
  credit ledgers, RR ledgers, or sessions.

For security questions or migration changes, consult the current
project maintainers before modifying database permissions.
