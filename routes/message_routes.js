const express = require('express');
const router = express.Router();
const { validatePagination, validateSearchQuery, isUuidLike } = require('../middleware/validate');

/**
 * Message routes.
 *
 * Room model (DM support):
 * - Channels use the channel NAME as room_id in messages (legacy behavior kept).
 * - Groups use the group UUID as room_id.
 * - DMs use a deterministic room id of the form "<uuid>_<uuid>" (sorted lexicographically).
 *   When a DM is first used, the server ensures a `rooms` row exists with type 'dm'
 *   and (when the table exists) creates `room_members` rows for both participants.
 *   We keep channel/group membership in their existing tables and use `rooms`/`room_members`
 *   for DMs to avoid overloading channel/group semantics.
 *
 * This keeps legacy channel/group behavior intact while making DMs first-class.
 */

function parseDmRoomId(roomId) {
  if (typeof roomId !== 'string') return null;
  const parts = roomId.split('_');
  if (parts.length !== 2) return null;
  const [a, b] = parts;
  if (!isUuidLike(a) || !isUuidLike(b)) return null;
  const [userA, userB] = [a, b].sort();
  return { userA, userB, canonicalId: `${userA}_${userB}` };
}

async function getChannelByRoomId(supabase, roomId) {
  // Legacy: channels are addressed by name (roomId is the channel name).
  const { data, error } = await supabase
    .from('channels')
    .select('id, name')
    .eq('name', roomId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function ensureDmRoomExists(supabase, roomId, userA, userB) {
  // Best-effort: create room and room_members for DM.
  // DM room IDs are stored as the deterministic "<uuid>_<uuid>" string in messages.room_id.
  try {
    await supabase.from('rooms').upsert([{ id: roomId, name: 'DM', type: 'dm' }], { onConflict: 'id' });
  } catch {
    // rooms.id may be UUID-only in some schemas; ignore and rely on messages.room_id string usage.
  }

  try {
    await supabase.from('room_members').upsert([
      { room_id: roomId, user_id: userA },
      { room_id: roomId, user_id: userB },
    ], { onConflict: 'room_id,user_id' });
  } catch {
    // room_members table may not exist or constraints may differ; safe to ignore.
  }
}

function escapeIlike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

/**
 * Build the set of rooms a user is allowed to search in.
 * Returns Map<roomId, { name, type }>. Nothing here trusts a client-supplied id:
 * membership is always derived from the authenticated user id.
 */
async function getSearchableRooms(supabase, userId) {
  const rooms = new Map();

  const [channelRows, groupRows, memberRows, friendRows] = await Promise.all([
    supabase.from('channel_members').select('channel_id').eq('user_id', userId),
    supabase.from('group_members').select('group_id').eq('user_id', userId),
    supabase.from('room_members').select('room_id').eq('user_id', userId),
    supabase.from('friends').select('user_id, friend_id').or(`user_id.eq.${userId},friend_id.eq.${userId}`),
  ]);

  const channelIds = (channelRows.data || []).map((r) => r.channel_id).filter(Boolean);
  if (channelIds.length) {
    const { data } = await supabase.from('channels').select('id, name').in('id', channelIds);
    (data || []).forEach((ch) => rooms.set(ch.name, { name: ch.name, type: 'channel' }));
  }

  const groupIds = (groupRows.data || []).map((r) => r.group_id).filter(Boolean);
  if (groupIds.length) {
    const { data } = await supabase.from('groups').select('id, name').in('id', groupIds);
    (data || []).forEach((grp) => rooms.set(grp.id, { name: grp.name || grp.id, type: 'group' }));
  }

  const genericIds = (memberRows.data || []).map((r) => r.room_id).filter(Boolean);
  if (genericIds.length) {
    const { data } = await supabase.from('rooms').select('id, name, type').in('id', genericIds);
    (data || []).forEach((room) => rooms.set(room.id, {
      name: room.name || room.id,
      type: room.type || 'room',
    }));
  }

  const otherUserIds = new Set();
  (friendRows.data || []).forEach((row) => {
    const other = row.user_id === userId ? row.friend_id : row.user_id;
    if (other && other !== userId) otherUserIds.add(other);
  });
  if (otherUserIds.size) {
    const { data } = await supabase.from('users').select('id, username').in('id', Array.from(otherUserIds));
    (data || []).forEach((user) => {
      const roomId = [userId, user.id].sort().join('_');
      rooms.set(roomId, { name: `@${user.username || user.id}`, type: 'dm' });
    });
  }

  return rooms;
}

async function ensureRoomMembership(supabase, roomId, userId) {
  // Returns { ok, status, message, roomType }.
  if (!roomId || typeof roomId !== 'string') {
    return { ok: false, status: 400, message: 'Invalid room id.' };
  }

  // DM room
  const dm = parseDmRoomId(roomId);
  if (dm) {
    if (userId !== dm.userA && userId !== dm.userB) {
      return { ok: false, status: 403, message: 'You are not a participant in this DM.' };
    }
    await ensureDmRoomExists(supabase, dm.canonicalId, dm.userA, dm.userB);
    return { ok: true, roomType: 'dm', canonicalRoomId: dm.canonicalId };
  }

  // Group room (UUID)
  if (isUuidLike(roomId)) {
    const { data: group, error: groupErr } = await supabase
      .from('groups')
      .select('id')
      .eq('id', roomId)
      .maybeSingle();
    if (groupErr) throw groupErr;
    if (group) {
      const { data: member, error: memberErr } = await supabase
        .from('group_members')
        .select('id')
        .eq('group_id', roomId)
        .eq('user_id', userId)
        .maybeSingle();
      if (memberErr) throw memberErr;
      if (!member) return { ok: false, status: 403, message: 'You are not a member of this group.' };
      return { ok: true, roomType: 'group', canonicalRoomId: roomId };
    }
  }

  // Channel room (name)
  const channel = await getChannelByRoomId(supabase, roomId);
  if (channel) {
    const { data: member, error: memberErr } = await supabase
      .from('channel_members')
      .select('id')
      .eq('channel_id', channel.id)
      .eq('user_id', userId)
      .maybeSingle();
    if (memberErr) throw memberErr;
    if (!member) return { ok: false, status: 403, message: 'You are not a member of this channel.' };
    return { ok: true, roomType: 'channel', canonicalRoomId: roomId, channelId: channel.id };
  }

  // Unknown room: allow only if it's a room the user belongs to in room_members (generic fallback).
  const { data: roomRow, error: roomErr } = await supabase
    .from('rooms')
    .select('id')
    .eq('id', roomId)
    .maybeSingle();
  if (!roomErr && roomRow) {
    const { data: rm, error: rmErr } = await supabase
      .from('room_members')
      .select('id')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .maybeSingle();
    if (rmErr) {
      return { ok: false, status: 403, message: 'Access denied for this room.' };
    }
    if (!rm) return { ok: false, status: 403, message: 'You are not a member of this room.' };
    return { ok: true, roomType: 'room', canonicalRoomId: roomId };
  }

  return { ok: false, status: 404, message: 'Room not found.' };
}

module.exports = (supabase) => {
  // GET /api/messages/search?q=&roomId= (must be before /:roomId)
  // roomId is optional. When omitted, search is scoped to rooms the authenticated
  // user belongs to (channels, groups, DMs and generic rooms) — never a raw
  // cross-room query.
  router.get('/search', validateSearchQuery, async (req, res, next) => {
    try {
      const userId = req.user.id;
      const q = String(req.query.q).trim();
      const roomId = typeof req.query.roomId === 'string' && req.query.roomId.trim()
        ? req.query.roomId.trim()
        : null;
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);

      let allowedRooms;
      if (roomId) {
        const access = await ensureRoomMembership(supabase, roomId, userId);
        if (!access.ok) return res.status(access.status).json({ message: access.message });
        const canonical = access.canonicalRoomId || roomId;
        allowedRooms = new Map([[canonical, { name: roomId, type: access.roomType || 'room' }]]);
      } else {
        allowedRooms = await getSearchableRooms(supabase, userId);
        if (allowedRooms.size === 0) return res.json([]);
      }

      const { data, error } = await supabase
        .from('messages')
        .select('*, sender:users(id, username), reactions(*)')
        .in('room_id', Array.from(allowedRooms.keys()))
        .ilike('content', `%${escapeIlike(q)}%`)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw error;

      const results = (data || []).map((msg) => {
        const meta = allowedRooms.get(msg.room_id) || { name: msg.room_id, type: 'room' };
        return { ...msg, roomName: meta.name, roomType: meta.type };
      });
      return res.json(results);
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/messages/:roomId?limit=&before=
  router.get('/:roomId', validatePagination, async (req, res, next) => {
    try {
      const { roomId } = req.params;
      const userId = req.user.id;

      const access = await ensureRoomMembership(supabase, roomId, userId);
      if (!access.ok) return res.status(access.status).json({ message: access.message });

      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
      const before = req.query.before ? new Date(req.query.before).toISOString() : null;

      let query = supabase
        .from('messages')
        .select('*, sender:users(id, username), reactions(*)')
        .eq('room_id', access.canonicalRoomId || roomId)
        .order('created_at', { ascending: false })
        .limit(limit);

      if (before) query = query.lt('created_at', before);

      const { data: messages, error } = await query;
      if (error) throw error;

      // Return in ascending chronological order for the UI.
      const ordered = (messages || []).slice().reverse();
      return res.json(ordered);
    } catch (err) {
      return next(err);
    }
  });

  return router;
};

// Export helpers for server/socket use.
module.exports._helpers = { parseDmRoomId, ensureRoomMembership, ensureDmRoomExists, getChannelByRoomId, getSearchableRooms };
