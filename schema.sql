-- PING CHAT APPLICATION DATABASE SCHEMA (complete)
-- Safe to re-run: uses IF NOT EXISTS / ON CONFLICT where practical.
-- Execute in PostgreSQL / Supabase SQL Editor.
--
-- IMPORTANT (server/runtime note):
-- The Node backend uses a centralized Supabase client (backend/lib/db.js).
-- It prefers SUPABASE_SERVICE_ROLE_KEY when present (server-side only, bypasses RLS
-- for trusted backend operations) and falls back to SUPABASE_ANON_KEY for local/dev.
-- NEVER expose SUPABASE_SERVICE_ROLE_KEY to the frontend. Frontend should use only
-- anon/public credentials if it talks to Supabase directly (this backend currently
-- performs DB access server-side).

BEGIN;

-- Extensions (for gen_random_uuid on Postgres; Supabase usually has pgcrypto enabled)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -------------------------
-- Users
-- -------------------------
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

-- -------------------------
-- Rooms (generic rooms; used for DMs and future room types)
-- DM convention used by the app:
--   room_id/messages.room_id = "<userA_uuid>_<userB_uuid>" (sorted lexicographically)
--   rooms.type = 'dm' and rooms.id stores that same string id for DM rooms.
-- Channels/groups also exist as first-class tables below (legacy/current app model).
-- -------------------------
CREATE TABLE IF NOT EXISTS public.rooms (
  id TEXT PRIMARY KEY,
  name TEXT,
  type TEXT NOT NULL DEFAULT 'group', -- 'dm' | 'group' | 'channel' (informational)
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Generic room members (used for DMs / generic rooms)
CREATE TABLE IF NOT EXISTS public.room_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id TEXT NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (room_id, user_id)
);

-- -------------------------
-- Channels (named rooms) - current app uses channel name as messages.room_id
-- -------------------------
CREATE TABLE IF NOT EXISTS public.channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT UNIQUE NOT NULL,
  description TEXT,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE TABLE IF NOT EXISTS public.channel_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id UUID NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (channel_id, user_id)
);

-- -------------------------
-- Groups (UUID room id used as messages.room_id)
-- -------------------------
CREATE TABLE IF NOT EXISTS public.groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE TABLE IF NOT EXISTS public.group_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member', -- 'admin' | 'member'
  joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (group_id, user_id)
);

-- -------------------------
-- Friends / contacts (one-direction row, app treats as mutual contact)
-- -------------------------
CREATE TABLE IF NOT EXISTS public.friends (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  friend_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT friends_no_self CHECK (user_id <> friend_id),
  UNIQUE (user_id, friend_id)
);

-- -------------------------
-- Messages
-- room_id is TEXT to support:
--   - channel name (legacy)
--   - group UUID string
--   - DM composite id "<uuid>_<uuid>"
-- -------------------------
CREATE TABLE IF NOT EXISTS public.messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id TEXT NOT NULL,
  sender_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  is_edited BOOLEAN NOT NULL DEFAULT false,
  is_deleted BOOLEAN NOT NULL DEFAULT false,
  attachment_url TEXT,
  attachment_type TEXT,
  attachment_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- -------------------------
-- Reactions
-- -------------------------
CREATE TABLE IF NOT EXISTS public.reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  UNIQUE (message_id, user_id, emoji)
);

-- -------------------------
-- Read receipts (last read timestamp per user per room)
-- -------------------------
CREATE TABLE IF NOT EXISTS public.message_reads (
  room_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  last_read_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  PRIMARY KEY (room_id, user_id)
);

-- -------------------------
-- Password reset tokens (single-use support)
-- Server stores only token_hash (SHA-256). JWT is still signed/verified for expiry/type.
-- -------------------------
CREATE TABLE IF NOT EXISTS public.password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- -------------------------
-- Indexes
-- -------------------------
CREATE INDEX IF NOT EXISTS idx_users_email ON public.users (email);
CREATE INDEX IF NOT EXISTS idx_users_username ON public.users (username);

CREATE INDEX IF NOT EXISTS idx_messages_room_id_created_at ON public.messages (room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON public.messages (sender_id);

CREATE INDEX IF NOT EXISTS idx_reactions_message_id ON public.reactions (message_id);
CREATE INDEX IF NOT EXISTS idx_reactions_user_id ON public.reactions (user_id);

CREATE INDEX IF NOT EXISTS idx_friends_user_id ON public.friends (user_id);
CREATE INDEX IF NOT EXISTS idx_friends_friend_id ON public.friends (friend_id);

CREATE INDEX IF NOT EXISTS idx_channel_members_user_id ON public.channel_members (user_id);
CREATE INDEX IF NOT EXISTS idx_channel_members_channel_id ON public.channel_members (channel_id);

CREATE INDEX IF NOT EXISTS idx_group_members_user_id ON public.group_members (user_id);
CREATE INDEX IF NOT EXISTS idx_group_members_group_id ON public.group_members (group_id);

CREATE INDEX IF NOT EXISTS idx_room_members_user_id ON public.room_members (user_id);
CREATE INDEX IF NOT EXISTS idx_room_members_room_id ON public.room_members (room_id);

CREATE INDEX IF NOT EXISTS idx_message_reads_room_id ON public.message_reads (room_id);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON public.password_reset_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at ON public.password_reset_tokens (expires_at);

-- -------------------------
-- Seed data
-- -------------------------
-- Match on `name`, not `id`: an existing DB may already have a `general`
-- channel with a different UUID, which would violate channels_name_key.
INSERT INTO public.channels (id, name, description)
VALUES ('00000000-0000-0000-0000-000000000001', 'general', 'General discussion')
ON CONFLICT (name) DO NOTHING;

-- Legacy/general room row for compatibility with older schema style.
-- Guard by name too so re-runs don't create a second stray room.
INSERT INTO public.rooms (id, name, type)
SELECT '00000000-0000-0000-0000-000000000001', 'General', 'group'
WHERE NOT EXISTS (SELECT 1 FROM public.rooms WHERE name = 'General')
ON CONFLICT (id) DO NOTHING;

-- -------------------------
-- RLS (Row Level Security)
-- The trusted Node backend should use SUPABASE_SERVICE_ROLE_KEY (bypasses RLS).
-- These policies lock down anon/authenticated client access by default.
-- -------------------------
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.message_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.password_reset_tokens ENABLE ROW LEVEL SECURITY;

-- Users: do NOT expose password_hash to anon/authenticated clients.
-- No select policy is created for anon/authenticated; service role bypasses RLS.
DROP POLICY IF EXISTS "users_no_anon_select" ON public.users;
CREATE POLICY "users_no_anon_select" ON public.users
  FOR SELECT TO anon
  USING (false);

-- Optional authenticated read of non-sensitive columns should be done via a view/RPC.
-- We intentionally do not create a broad authenticated SELECT policy on users here.

-- Deny direct client writes by default (backend/service role handles writes).
DROP POLICY IF EXISTS "rooms_no_direct_client_writes" ON public.rooms;
CREATE POLICY "rooms_no_direct_client_writes" ON public.rooms FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "room_members_no_direct_client_access" ON public.room_members;
CREATE POLICY "room_members_no_direct_client_access" ON public.room_members FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "channels_no_direct_client_writes" ON public.channels;
CREATE POLICY "channels_no_direct_client_writes" ON public.channels FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "channel_members_no_direct_client_access" ON public.channel_members;
CREATE POLICY "channel_members_no_direct_client_access" ON public.channel_members FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "groups_no_direct_client_writes" ON public.groups;
CREATE POLICY "groups_no_direct_client_writes" ON public.groups FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "group_members_no_direct_client_access" ON public.group_members;
CREATE POLICY "group_members_no_direct_client_access" ON public.group_members FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "friends_no_direct_client_access" ON public.friends;
CREATE POLICY "friends_no_direct_client_access" ON public.friends FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "messages_no_direct_client_access" ON public.messages;
CREATE POLICY "messages_no_direct_client_access" ON public.messages FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "reactions_no_direct_client_access" ON public.reactions;
CREATE POLICY "reactions_no_direct_client_access" ON public.reactions FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "message_reads_no_direct_client_access" ON public.message_reads;
CREATE POLICY "message_reads_no_direct_client_access" ON public.message_reads FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "password_reset_tokens_no_client_access" ON public.password_reset_tokens;
CREATE POLICY "password_reset_tokens_no_client_access" ON public.password_reset_tokens FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

-- -------------------------
-- Storage bucket for chat attachments
-- Uploads go through the authenticated backend endpoint (POST /api/attachments),
-- which uses the server-side Supabase client. The bucket is public for reads so
-- image/file links render without signed URLs.
-- -------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('attachments', 'attachments', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "attachments_public_read" ON storage.objects;
CREATE POLICY "attachments_public_read" ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'attachments');

COMMIT;
