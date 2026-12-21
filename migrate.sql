-- Idempotent migration for databases created with the original PING schema.
-- Safe on fresh/partial databases: creates missing tables and skips missing constraints.
-- For a completely fresh database you can run schema.sql directly instead.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Ensure the base tables exist with their final shapes before altering anything.
CREATE TABLE IF NOT EXISTS public.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  avatar_url TEXT,
  is_online BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE TABLE IF NOT EXISTS public.rooms (
  id TEXT PRIMARY KEY,
  name TEXT,
  type TEXT NOT NULL DEFAULT 'group',
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Drop any FKs that block widening room ids from UUID to TEXT.
-- Handles constraint names that differ from the original schema.
DO $$
DECLARE c RECORD;
BEGIN
  IF to_regclass('public.rooms') IS NOT NULL THEN
    IF to_regclass('public.messages') IS NOT NULL THEN
      FOR c IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.messages'::regclass
          AND contype = 'f'
          AND confrelid = 'public.rooms'::regclass
      LOOP
        EXECUTE format('ALTER TABLE public.messages DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END IF;

    IF to_regclass('public.room_members') IS NOT NULL THEN
      FOR c IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.room_members'::regclass
          AND contype = 'f'
          AND confrelid = 'public.rooms'::regclass
      LOOP
        EXECUTE format('ALTER TABLE public.room_members DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END IF;
  END IF;
END $$;

-- Widen rooms.id to TEXT. Drop the UUID default first so the cast is clean.
DO $$
BEGIN
  IF to_regclass('public.rooms') IS NOT NULL THEN
    ALTER TABLE public.rooms ALTER COLUMN id DROP DEFAULT;
    ALTER TABLE public.rooms ALTER COLUMN id TYPE TEXT USING id::text;
  END IF;
END $$;

-- Widen messages.room_id to TEXT if the table exists.
DO $$
BEGIN
  IF to_regclass('public.messages') IS NOT NULL THEN
    ALTER TABLE public.messages ALTER COLUMN room_id TYPE TEXT USING room_id::text;
  END IF;
END $$;

-- Create room_members with the final shape if it is missing.
CREATE TABLE IF NOT EXISTS public.room_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (room_id, user_id)
);

-- Ensure room_members.room_id is TEXT and the FK back to rooms exists.
DO $$
BEGIN
  IF to_regclass('public.room_members') IS NOT NULL THEN
    ALTER TABLE public.room_members ALTER COLUMN room_id TYPE TEXT USING room_id::text;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.room_members'::regclass
        AND conname = 'room_members_room_id_fkey'
    ) THEN
      ALTER TABLE public.room_members
        ADD CONSTRAINT room_members_room_id_fkey
        FOREIGN KEY (room_id) REFERENCES public.rooms(id) ON DELETE CASCADE;
    END IF;
  END IF;
END $$;

-- Add columns introduced after the first version of the app.
DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    ALTER TABLE public.users
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now());
  END IF;

  IF to_regclass('public.messages') IS NOT NULL THEN
    ALTER TABLE public.messages
      ADD COLUMN IF NOT EXISTS is_edited BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS attachment_url TEXT,
      ADD COLUMN IF NOT EXISTS attachment_type TEXT,
      ADD COLUMN IF NOT EXISTS attachment_name TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now());
  END IF;
END $$;

-- Then run schema.sql to create the remaining tables, indexes, RLS policies,
-- seed rows, and the attachments storage bucket.

COMMIT;
