require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const jwt = require('jsonwebtoken');

const supabase = require('./lib/db');
const logger = require('./lib/logger');
const { requireAuth } = require('./middleware/auth');
const { isNonEmptyString } = require('./middleware/validate');
const messageRouteHelpers = require('./routes/message_routes')._helpers || {};

// ---------------------------
// Boot-time environment check
// ---------------------------
const REQUIRED_ENV = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'JWT_SECRET'];
const missingEnv = REQUIRED_ENV.filter((name) => !process.env[name] || String(process.env[name]).trim() === '');
if (missingEnv.length > 0) {
  logger.error(`Missing required environment variables: ${missingEnv.join(', ')}`);
  process.exit(1);
}

if (!supabase) {
  logger.error('Supabase client could not be initialized. Check SUPABASE_URL and SUPABASE_*_KEY.');
  process.exit(1);
}

// Diagnostic only: never log the key itself, just what kind of key it looks like.
// Catches the common mistake of pasting the publishable/anon key into this slot.
function serviceKeyKind(key) {
  if (!key) return 'missing';
  if (key.startsWith('sb_secret_')) return 'secret';
  if (key.startsWith('sb_publishable_')) return 'publishable';
  if (key.startsWith('eyJ')) {
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
      return payload.role === 'service_role' ? 'secret' : `jwt-${payload.role || 'unknown'}`;
    } catch {
      return 'jwt-unknown';
    }
  }
  return 'unknown';
}

const serviceKeyKindValue = serviceKeyKind(process.env.SUPABASE_SERVICE_ROLE_KEY);
if (serviceKeyKindValue === 'missing') {
  logger.warn('SUPABASE_SERVICE_ROLE_KEY is not set; RLS policies may block backend DB access. Set it in production.');
} else {
  logger.info('Supabase server key check', { kind: serviceKeyKindValue });
  if (serviceKeyKindValue !== 'secret') {
    logger.error('SUPABASE_SERVICE_ROLE_KEY is NOT a service/secret key. Writes will fail with RLS errors (42501).');
  }
}

const app = express();
// Render (and most PaaS hosts) terminate TLS at a single trusted reverse proxy.
// Without this, express-rate-limit rejects X-Forwarded-For and cannot see client IPs.
app.set('trust proxy', 1);
const server = http.createServer(app);

// ---------------------------
// CORS allowlist
// ---------------------------
function parseAllowedOrigins() {
  const fromEnv = (process.env.CLIENT_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const defaults = ['http://localhost:5173', 'http://127.0.0.1:5173'];
  const all = [...new Set([...fromEnv, ...defaults])];
  return all;
}

const allowedOrigins = parseAllowedOrigins();

function isOriginAllowed(origin) {
  if (!origin) return true; // non-browser / same-origin / curl
  if (allowedOrigins.includes(origin)) return true;
  // Allow localhost/127.0.0.1 dev ports.
  try {
    const url = new URL(origin);
    if ((url.hostname === 'localhost' || url.hostname === '127.0.0.1') && (process.env.NODE_ENV !== 'production')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

const corsOptions = {
  origin(origin, callback) {
    if (isOriginAllowed(origin)) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));

// ---------------------------
// Rate limiting
// ---------------------------
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests. Please try again later.' },
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many password reset requests. Please try again later.' },
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests. Please slow down.' },
});

const attachmentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many uploads. Please slow down.' },
});

// Apply general limiter to API (looser). Specific auth limiters mounted below.
app.use('/api', apiLimiter);

// ---------------------------
// Socket.IO
// ---------------------------
const io = new Server(server, {
  cors: {
    origin(origin, callback) {
      if (isOriginAllowed(origin)) return callback(null, true);
      return callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

// Presence map: userId -> Set of socketIds (supports multiple tabs/devices)
const onlineUsers = new Map();

function addOnlineSocket(userId, socketId) {
  if (!onlineUsers.has(userId)) onlineUsers.set(userId, new Set());
  onlineUsers.get(userId).add(socketId);
}

function removeOnlineSocket(userId, socketId) {
  const set = onlineUsers.get(userId);
  if (!set) return;
  set.delete(socketId);
  if (set.size === 0) onlineUsers.delete(userId);
}

function getOnlineUserIds() {
  return Array.from(onlineUsers.keys());
}

// roomId -> Map(userId -> lastReadAt ISO string)
const readState = new Map();

function getRoomReadState(roomId) {
  const entries = readState.get(roomId);
  if (!entries) return {};
  const out = {};
  for (const [userId, lastReadAt] of entries.entries()) out[userId] = lastReadAt;
  return out;
}

function setRoomReadState(roomId, userId, lastReadAt) {
  if (!readState.has(roomId)) readState.set(roomId, new Map());
  readState.get(roomId).set(userId, lastReadAt);
}

function getSocketToken(socket) {
  const authToken = socket.handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) return authToken.trim();
  const header = socket.handshake?.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim();
  return null;
}

function verifySocketToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (!decoded || !decoded.id) throw new Error('Invalid token payload');
  if (decoded.type && decoded.type !== 'auth') throw new Error('Invalid token type');
  return { id: decoded.id, username: decoded.username || null, email: decoded.email || null };
}

function socketAuthed(socket) {
  return Boolean(socket.userId);
}

function requireSocketAuth(socket, eventName) {
  if (!socketAuthed(socket)) {
    socket.emit('auth_error', { message: 'Authentication required.', event: eventName });
    return false;
  }
  return true;
}

function normalizeContent(content) {
  return typeof content === 'string' ? content.trim() : '';
}

function safeAttachmentUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? value : null;
  } catch {
    return null;
  }
}

// Insert a message with attachment metadata. Falls back to the legacy shape if
// the deployed database has not run the updated schema.sql yet.
async function insertMessage(insertPayload) {
  const { data, error } = await supabase
    .from('messages')
    .insert([insertPayload])
    .select('*, sender:users(id, username), reactions(*)')
    .single();
  if (!error) return { data, error: null };

  const missingAttachmentColumn = /attachment_(url|type|name)/i.test(error.message || '');
  if (!missingAttachmentColumn) return { data: null, error };

  const legacyPayload = { ...insertPayload };
  delete legacyPayload.attachment_url;
  delete legacyPayload.attachment_type;
  delete legacyPayload.attachment_name;
  return supabase
    .from('messages')
    .insert([legacyPayload])
    .select('*, sender:users(id, username), reactions(*)')
    .single()
    .then((res) => ({
      data: res.data ? {
        ...res.data,
        attachment_url: insertPayload.attachment_url || null,
        attachment_type: insertPayload.attachment_type || null,
        attachment_name: insertPayload.attachment_name || null,
      } : null,
      error: res.error,
    }));
}

async function isChannelMember(channelName, userId) {
  const { data: channel, error: channelErr } = await supabase
    .from('channels')
    .select('id')
    .eq('name', channelName)
    .maybeSingle();
  if (channelErr) throw channelErr;
  if (!channel) return { isChannel: false, isMember: false, channel: null };

  const { data: member, error: memberErr } = await supabase
    .from('channel_members')
    .select('id')
    .eq('channel_id', channel.id)
    .eq('user_id', userId)
    .maybeSingle();
  if (memberErr) throw memberErr;
  return { isChannel: true, isMember: Boolean(member), channel };
}

async function isGroupMember(groupId, userId) {
  const { data, error } = await supabase
    .from('group_members')
    .select('id, role')
    .eq('group_id', groupId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data ? { isMember: true, role: data.role } : { isMember: false, role: null };
}

function parseDmRoomId(roomId) {
  if (typeof roomId !== 'string') return null;
  const parts = roomId.split('_');
  if (parts.length !== 2) return null;
  const [a, b] = parts;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidRe.test(a) || !uuidRe.test(b)) return null;
  const [userA, userB] = [a, b].sort();
  return { userA, userB, canonicalId: `${userA}_${userB}` };
}

async function ensureDmRoom(roomId, userA, userB) {
  // Best-effort: create room and room_members for DM.
  // DM room IDs are stored as the deterministic "<uuid>_<uuid>" string in messages.room_id.
  try {
    await supabase.from('rooms').upsert([{ id: roomId, name: 'DM', type: 'dm' }], { onConflict: 'id' });
  } catch (err) {
    // rooms.id may be UUID in some schemas; ignore and rely on message.room_id string usage.
    logger.warn('ensureDmRoom: could not upsert rooms row (may be schema mismatch)', { roomId, error: err.message });
  }

  try {
    await supabase.from('room_members').upsert([
      { room_id: roomId, user_id: userA },
      { room_id: roomId, user_id: userB },
    ], { onConflict: 'room_id,user_id' });
  } catch (err) {
    // room_members table may not exist; ignore.
    logger.warn('ensureDmRoom: could not upsert room_members (table may be missing)', { roomId, error: err.message });
  }
}

async function canAccessRoom(roomId, userId) {
  const dm = parseDmRoomId(roomId);
  if (dm) {
    const isParticipant = userId === dm.userA || userId === dm.userB;
    return { ok: isParticipant, type: 'dm', dm, reason: isParticipant ? null : 'not_dm_participant' };
  }

  // Group (UUID)
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (uuidRe.test(roomId)) {
    const { data: group, error: groupErr } = await supabase.from('groups').select('id').eq('id', roomId).maybeSingle();
    if (groupErr) throw groupErr;
    if (group) {
      const membership = await isGroupMember(roomId, userId);
      return { ok: membership.isMember, type: 'group', role: membership.role, reason: membership.isMember ? null : 'not_group_member' };
    }
  }

  // Channel (name)
  const channelCheck = await isChannelMember(roomId, userId);
  if (channelCheck.isChannel) {
    return { ok: channelCheck.isMember, type: 'channel', channel: channelCheck.channel, reason: channelCheck.isMember ? null : 'not_channel_member' };
  }

  // Fallback: rooms/room_members generic room
  try {
    const { data: room, error } = await supabase.from('rooms').select('id, type').eq('id', roomId).maybeSingle();
    if (!error && room) {
      const { data: rm, error: rmErr } = await supabase
        .from('room_members')
        .select('id')
        .eq('room_id', roomId)
        .eq('user_id', userId)
        .maybeSingle();
      if (!rmErr && rm) return { ok: true, type: room.type || 'room' };
      return { ok: false, type: room.type || 'room', reason: 'not_room_member' };
    }
  } catch {
    // ignore
  }

  return { ok: false, type: 'unknown', reason: 'room_not_found' };
}

io.on('connection', (socket) => {
  logger.info('Socket connected', { socketId: socket.id });

  // Allow token via handshake auth as well.
  const handshakeToken = getSocketToken(socket);
  if (handshakeToken) {
    try {
      const user = verifySocketToken(handshakeToken);
      socket.userId = user.id;
      socket.username = user.username;
      socket.user = user;
      addOnlineSocket(user.id, socket.id);
      socket.join(user.id);
      io.emit('online_users', getOnlineUserIds());
      logger.info('Socket authenticated via handshake', { socketId: socket.id, userId: user.id });
    } catch (err) {
      logger.warn('Socket handshake auth failed', { socketId: socket.id, error: err.message });
      // Do not disconnect immediately; allow explicit setup event for backwards compat.
    }
  }

  socket.on('setup', (userData) => {
    try {
      const token = (userData && typeof userData.token === 'string' && userData.token)
        || (userData && typeof userData.accessToken === 'string' && userData.accessToken)
        || getSocketToken(socket);

      if (!token) {
        socket.emit('auth_error', { message: 'Missing authentication token.' });
        socket.disconnect(true);
        return;
      }

      const user = verifySocketToken(token);
      socket.userId = user.id;
      socket.username = user.username;
      socket.user = user;

      addOnlineSocket(user.id, socket.id);
      socket.join(user.id); // personal room for direct events

      socket.emit('setup_complete', { id: user.id, username: user.username });
      io.emit('online_users', getOnlineUserIds());
    } catch (err) {
      logger.warn('Socket setup auth failed', { socketId: socket.id, error: err.message });
      socket.emit('auth_error', { message: 'Invalid or expired token.' });
      socket.disconnect(true);
    }
  });

  socket.on('join_room', async (roomId) => {
    try {
      if (!requireSocketAuth(socket, 'join_room')) return;
      if (typeof roomId !== 'string' || !roomId.trim()) return;
      const normalizedRoomId = roomId.trim();

      const access = await canAccessRoom(normalizedRoomId, socket.userId);
      if (!access.ok) {
        socket.emit('room_error', { message: 'Access denied for this room.', roomId: normalizedRoomId });
        return;
      }
      socket.join(normalizedRoomId);
      const canonicalRoomId = access.dm?.canonicalId || normalizedRoomId;
      try {
        const { data: readRows, error: readErr } = await supabase
          .from('message_reads')
          .select('user_id, last_read_at')
          .eq('room_id', canonicalRoomId);
        if (!readErr && readRows) {
          readRows.forEach((row) => setRoomReadState(canonicalRoomId, row.user_id, row.last_read_at));
        }
      } catch {
        // Older DBs without message_reads still get in-memory receipts.
      }
      socket.emit('read_state', { roomId: normalizedRoomId, receipts: getRoomReadState(canonicalRoomId) });
    } catch (err) {
      logger.error('join_room error', err);
      socket.emit('room_error', { message: 'Failed to join room.' });
    }
  });

  // Explicit DM join/create event. Client can emit join_dm with otherUserId.
  socket.on('join_dm', async ({ otherUserId } = {}) => {
    try {
      if (!requireSocketAuth(socket, 'join_dm')) return;
      if (typeof otherUserId !== 'string') {
        socket.emit('room_error', { message: 'otherUserId is required.' });
        return;
      }
      const dm = parseDmRoomId(`${socket.userId}_${otherUserId}`) || parseDmRoomId(`${otherUserId}_${socket.userId}`);
      // parseDmRoomId sorts; also validate by constructing directly.
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidRe.test(otherUserId)) {
        socket.emit('room_error', { message: 'Invalid otherUserId.' });
        return;
      }
      const [userA, userB] = [socket.userId, otherUserId].sort();
      const roomId = `${userA}_${userB}`;
      await ensureDmRoom(roomId, userA, userB);
      socket.join(roomId);
      socket.emit('dm_ready', { roomId, userA, userB });
    } catch (err) {
      logger.error('join_dm error', err);
      socket.emit('room_error', { message: 'Failed to join DM.' });
    }
  });

  socket.on('leave_room', (roomId) => {
    if (!requireSocketAuth(socket, 'leave_room')) return;
    if (typeof roomId !== 'string') return;
    socket.leave(roomId);
  });

  // Read receipts: mark everything in a room as read for this user.
  socket.on('mark_read', async ({ roomId } = {}) => {
    try {
      if (!requireSocketAuth(socket, 'mark_read')) return;
      if (typeof roomId !== 'string' || !roomId.trim()) return;
      const normalizedRoomId = roomId.trim();
      const access = await canAccessRoom(normalizedRoomId, socket.userId);
      if (!access.ok) return;

      const canonicalRoomId = access.dm?.canonicalId || normalizedRoomId;
      const lastReadAt = new Date().toISOString();
      setRoomReadState(canonicalRoomId, socket.userId, lastReadAt);

      // Persist best-effort; older DBs without message_reads still work in-memory.
      try {
        await supabase.from('message_reads').upsert(
          [{ room_id: canonicalRoomId, user_id: socket.userId, last_read_at: lastReadAt }],
          { onConflict: 'room_id,user_id' }
        );
      } catch (err) {
        logger.warn('mark_read persistence skipped', { roomId: canonicalRoomId, error: err.message });
      }

      io.in(canonicalRoomId).emit('read_updated', {
        roomId: canonicalRoomId,
        userId: socket.userId,
        lastReadAt,
      });
    } catch (err) {
      logger.error('mark_read error', err);
    }
  });

  socket.on('typing', ({ roomId } = {}) => {
    if (!requireSocketAuth(socket, 'typing')) return;
    if (typeof roomId !== 'string' || !roomId.trim()) return;
    // Only emit if the socket is actually in the room.
    if (!socket.rooms.has(roomId)) return;
    socket.to(roomId).emit('user_typing', { username: socket.username || 'Someone', roomId, userId: socket.userId });
  });

  socket.on('stop_typing', ({ roomId } = {}) => {
    if (!requireSocketAuth(socket, 'stop_typing')) return;
    if (typeof roomId !== 'string' || !roomId.trim()) return;
    if (!socket.rooms.has(roomId)) return;
    socket.to(roomId).emit('user_stop_typing', { username: socket.username || 'Someone', roomId, userId: socket.userId });
  });

  socket.on('send_message', async ({ roomId, content, attachment, attachmentUrl, attachmentType, attachmentName } = {}) => {
    try {
      if (!requireSocketAuth(socket, 'send_message')) return;
      if (typeof roomId !== 'string' || !roomId.trim()) {
        socket.emit('message_error', { message: 'roomId is required.' });
        return;
      }
      const normalizedRoomId = roomId.trim();
      const cleanContent = normalizeContent(content);
      if (!cleanContent) {
        socket.emit('message_error', { message: 'Message content is required.' });
        return;
      }
      if (cleanContent.length > 5000) {
        socket.emit('message_error', { message: 'Message is too long.' });
        return;
      }

      const access = await canAccessRoom(normalizedRoomId, socket.userId);
      if (!access.ok) {
        socket.emit('message_error', { message: 'You do not have access to this room.' });
        return;
      }

      // Ensure DM room exists before insert.
      if (access.type === 'dm' && access.dm) {
        await ensureDmRoom(access.dm.canonicalId, access.dm.userA, access.dm.userB);
      }

      const canonicalRoomId = access.dm?.canonicalId || normalizedRoomId;
      const uploadUrl = safeAttachmentUrl(attachmentUrl || attachment?.url);
      const insertPayload = {
        room_id: canonicalRoomId,
        sender_id: socket.userId,
        content: cleanContent,
        ...(uploadUrl ? {
          attachment_url: uploadUrl,
          attachment_type: String(attachmentType || attachment?.type || '').slice(0, 100) || null,
          attachment_name: String(attachmentName || attachment?.name || '').slice(0, 255) || null,
        } : {}),
      };
      const { data: newMsg, error } = await insertMessage(insertPayload);

      if (error) throw error;

      // Ensure sender has joined the room before emitting.
      socket.join(canonicalRoomId);
      io.in(canonicalRoomId).emit('receive_message', newMsg);
    } catch (err) {
      logger.error('Socket send_message error', err);
      socket.emit('message_error', { message: 'Failed to send message.' });
    }
  });

  socket.on('edit_message', async ({ messageId, content, roomId } = {}) => {
    try {
      if (!requireSocketAuth(socket, 'edit_message')) return;
      if (typeof messageId !== 'string' || !messageId.trim()) {
        socket.emit('message_error', { message: 'messageId is required.' });
        return;
      }
      const cleanContent = normalizeContent(content);
      if (!cleanContent) {
        socket.emit('message_error', { message: 'Message content is required.' });
        return;
      }

      const { data: existing, error: existingErr } = await supabase
        .from('messages')
        .select('id, sender_id, room_id')
        .eq('id', messageId)
        .maybeSingle();
      if (existingErr) throw existingErr;
      if (!existing) {
        socket.emit('message_error', { message: 'Message not found.' });
        return;
      }
      if (existing.sender_id !== socket.userId) {
        socket.emit('message_error', { message: 'You can only edit your own messages.' });
        return;
      }

      const targetRoomId = roomId || existing.room_id;
      const access = await canAccessRoom(targetRoomId, socket.userId);
      if (!access.ok) {
        socket.emit('message_error', { message: 'You do not have access to this room.' });
        return;
      }

      const { data: updatedMsg, error } = await supabase
        .from('messages')
        .update({ content: cleanContent, is_edited: true })
        .eq('id', messageId)
        .eq('sender_id', socket.userId)
        .select('*, sender:users(id, username), reactions(*)')
        .single();
      if (error) throw error;

      io.in(existing.room_id).emit('message_edited', updatedMsg);
    } catch (err) {
      logger.error('Socket edit_message error', err);
      socket.emit('message_error', { message: 'Failed to edit message.' });
    }
  });

  socket.on('delete_message', async ({ messageId, roomId } = {}) => {
    try {
      if (!requireSocketAuth(socket, 'delete_message')) return;
      if (typeof messageId !== 'string' || !messageId.trim()) {
        socket.emit('message_error', { message: 'messageId is required.' });
        return;
      }

      const { data: existing, error: existingErr } = await supabase
        .from('messages')
        .select('id, sender_id, room_id')
        .eq('id', messageId)
        .maybeSingle();
      if (existingErr) throw existingErr;
      if (!existing) {
        socket.emit('message_error', { message: 'Message not found.' });
        return;
      }

      // Allow sender to delete their own message. (Group admin delete could be added later.)
      if (existing.sender_id !== socket.userId) {
        // Optional: allow group admin to delete.
        let allowed = false;
        const targetRoomId = roomId || existing.room_id;
        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (uuidRe.test(targetRoomId)) {
          const { data: group } = await supabase.from('groups').select('id').eq('id', targetRoomId).maybeSingle();
          if (group) {
            const membership = await isGroupMember(targetRoomId, socket.userId);
            allowed = membership.isMember && membership.role === 'admin';
          }
        }
        if (!allowed) {
          socket.emit('message_error', { message: 'You can only delete your own messages.' });
          return;
        }
      }

      const targetRoomId = roomId || existing.room_id;
      const access = await canAccessRoom(targetRoomId, socket.userId);
      if (!access.ok) {
        socket.emit('message_error', { message: 'You do not have access to this room.' });
        return;
      }

      const { error } = await supabase.from('messages').delete().eq('id', messageId);
      if (error) throw error;

      io.in(existing.room_id).emit('message_deleted', { messageId, roomId: existing.room_id });
    } catch (err) {
      logger.error('Socket delete_message error', err);
      socket.emit('message_error', { message: 'Failed to delete message.' });
    }
  });

  socket.on('toggle_reaction', async ({ messageId, emoji, roomId } = {}) => {
    try {
      if (!requireSocketAuth(socket, 'toggle_reaction')) return;
      if (typeof messageId !== 'string' || !messageId.trim()) {
        socket.emit('message_error', { message: 'messageId is required.' });
        return;
      }
      if (typeof emoji !== 'string' || !emoji.trim() || emoji.length > 32) {
        socket.emit('message_error', { message: 'A valid emoji is required.' });
        return;
      }

      const { data: msg, error: msgErr } = await supabase
        .from('messages')
        .select('id, room_id')
        .eq('id', messageId)
        .maybeSingle();
      if (msgErr) throw msgErr;
      if (!msg) {
        socket.emit('message_error', { message: 'Message not found.' });
        return;
      }

      const targetRoomId = roomId || msg.room_id;
      const access = await canAccessRoom(targetRoomId, socket.userId);
      if (!access.ok) {
        socket.emit('message_error', { message: 'You do not have access to this room.' });
        return;
      }

      const cleanEmoji = emoji.trim();
      const { data: existing, error: existingErr } = await supabase
        .from('reactions')
        .select('id')
        .eq('message_id', messageId)
        .eq('user_id', socket.userId)
        .eq('emoji', cleanEmoji)
        .maybeSingle();
      if (existingErr) throw existingErr;

      if (existing) {
        const { error: delErr } = await supabase.from('reactions').delete().eq('id', existing.id);
        if (delErr) throw delErr;
      } else {
        const { error: insErr } = await supabase
          .from('reactions')
          .insert([{ message_id: messageId, user_id: socket.userId, emoji: cleanEmoji }]);
        if (insErr) throw insErr;
      }

      const { data: reactions, error: reactErr } = await supabase
        .from('reactions')
        .select('*')
        .eq('message_id', messageId);
      if (reactErr) throw reactErr;

      io.in(msg.room_id).emit('reaction_updated', { messageId, reactions: reactions || [], roomId: msg.room_id });
    } catch (err) {
      logger.error('Socket toggle_reaction error', err);
      socket.emit('message_error', { message: 'Failed to update reaction.' });
    }
  });

  socket.on('disconnect', (reason) => {
    if (socket.userId) {
      removeOnlineSocket(socket.userId, socket.id);
      io.emit('online_users', getOnlineUserIds());
    }
    logger.info('Socket disconnected', { socketId: socket.id, userId: socket.userId || null, reason });
  });
});

// ---------------------------
// Routes
// ---------------------------
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, status: 'healthy', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// Public auth/password endpoints (with strict rate limits)
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/password/forgot-password', forgotPasswordLimiter);

app.use('/api/auth', require('./routes/auth_routes'));
app.use('/api/password', require('./routes/password_routes'));

// Protected API routes
app.use('/api/users', requireAuth, require('./routes/user_routes')(supabase));
app.use('/api/channels', requireAuth, require('./routes/channel_routes')(supabase, io));
app.use('/api/groups', requireAuth, require('./routes/group_routes')(supabase, io));
app.use('/api/friends', requireAuth, require('./routes/friend_routes')(supabase, io));
app.use('/api/messages', requireAuth, require('./routes/message_routes')(supabase));
app.use('/api/attachments', attachmentLimiter, requireAuth, require('./routes/attachment_routes')(supabase));

// 404 for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Not found.' });
});

// Centralized error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'CORS origin not allowed.' });
  }

  if (err && err.name === 'MulterError') {
    return res.status(400).json({
      message: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 10MB).' : 'Invalid upload.',
    });
  }

  const status = err.status || err.statusCode || 500;
  const isServerError = status >= 500;
  if (isServerError) {
    logger.error('Unhandled request error', { message: err.message, stack: err.stack, path: req.path, method: req.method });
  } else {
    logger.warn('Request error', { message: err.message, status, path: req.path, method: req.method });
  }

  return res.status(status).json({
    message: isServerError ? 'Internal server error.' : (err.message || 'Request failed.'),
  });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  logger.info(`Server running on http://localhost:${PORT}`, { port: PORT, allowedOrigins });
});

// Graceful shutdown
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}. Shutting down gracefully...`);

  // Stop accepting new connections
  server.close((err) => {
    if (err) {
      logger.error('Error closing HTTP server', err);
      process.exit(1);
    }
    logger.info('HTTP server closed.');
    process.exit(0);
  });

  try {
    await io.close();
    logger.info('Socket.IO server closed.');
  } catch (err) {
    logger.error('Error closing Socket.IO server', err);
  }

  // Failsafe exit
  setTimeout(() => {
    logger.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', reason instanceof Error ? reason : { reason: String(reason) });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', err);
  // Exit after logging; process may be in an undefined state.
  shutdown('uncaughtException');
});
