const express = require('express');
const router = express.Router();
const { validateChannelCreate, isUuidLike } = require('../middleware/validate');

module.exports = (supabase, io) => {
  // GET /api/channels
  // Returns channels the authenticated user is a member of.
  // Back-compat: if userId query is provided, it must match the authenticated user.
  router.get('/', async (req, res, next) => {
    try {
      const authUserId = req.user.id;
      const requestedUserId = req.query.userId;

      if (requestedUserId && requestedUserId !== authUserId) {
        return res.status(403).json({ message: 'You can only view your own channels.' });
      }

      const { data: memberRows, error: memberErr } = await supabase
        .from('channel_members')
        .select('channel_id, channels(*)')
        .eq('user_id', authUserId);

      if (memberErr) throw memberErr;

      const userChannels = (memberRows || [])
        .map((m) => m.channels)
        .filter(Boolean);

      return res.json(userChannels);
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/channels/create
  router.post('/create', validateChannelCreate, async (req, res, next) => {
    try {
      const createdBy = req.user.id;
      const cleanName = String(req.body.name).trim().toLowerCase().replace(/\s+/g, '-');
      const description = typeof req.body.description === 'string' ? req.body.description.trim() : null;

      // Back-compat: ignore client-supplied createdBy and use the authenticated user.
      const { data, error } = await supabase
        .from('channels')
        .insert([{ name: cleanName, description, created_by: createdBy }])
        .select()
        .single();

      if (error) {
        if (error.code === '23505') {
          return res.status(400).json({ message: 'Channel name already exists.' });
        }
        throw error;
      }

      // Ensure creator is a member.
      const { error: memberError } = await supabase
        .from('channel_members')
        .insert([{ user_id: createdBy, channel_id: data.id }]);

      // Ignore duplicate membership errors.
      if (memberError && memberError.code !== '23505') throw memberError;

      if (io) io.emit('channel_created', data);
      return res.status(201).json(data);
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/channels/:channelId/members (auth + membership required)
  router.get('/:channelId/members', async (req, res, next) => {
    try {
      const { channelId } = req.params;
      const userId = req.user.id;
      if (!isUuidLike(channelId)) return res.status(400).json({ message: 'Invalid channel id.' });

      const { data: membership, error: membershipError } = await supabase
        .from('channel_members')
        .select('id')
        .eq('channel_id', channelId)
        .eq('user_id', userId)
        .maybeSingle();
      if (membershipError) throw membershipError;
      if (!membership) return res.status(403).json({ message: 'You are not a member of this channel.' });

      const { data: members, error } = await supabase
        .from('channel_members')
        .select('user_id, role, user:users(id, username, email)')
        .eq('channel_id', channelId)
        .order('created_at', { ascending: true });

      if (error) throw error;
      return res.json((members || []).map((m) => ({ ...m.user, role: m.role })));
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/channels/leave (auth required)
  // Body: { channelId } (preferred). Also accepts channelId param style for convenience.
  router.post('/leave', async (req, res, next) => {
    try {
      const userId = req.user.id;
      const channelId = req.body?.channelId;
      if (!isUuidLike(channelId)) return res.status(400).json({ message: 'A valid channelId is required.' });

      // Prevent leaving the default General channel by name guard if desired; not required.
      const { error } = await supabase
        .from('channel_members')
        .delete()
        .eq('channel_id', channelId)
        .eq('user_id', userId);

      if (error) throw error;

      if (io) {
        io.to(userId).emit('channel_left', { channelId, userId });
      }
      return res.json({ message: 'Left channel successfully.', channelId });
    } catch (err) {
      return next(err);
    }
  });

  return router;
};
