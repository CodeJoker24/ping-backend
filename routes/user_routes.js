const express = require('express');
const jwt = require('jsonwebtoken');
const router = express.Router();
const { isUuidLike } = require('../middleware/validate');

module.exports = (supabase) => {
  // GET /api/users/search?username=...
  // Auth required (mounted behind auth middleware). Uses req.user.id to exclude self.
  router.get('/search', async (req, res, next) => {
    try {
      const raw = req.query.username;
      const username = typeof raw === 'string' ? raw.trim() : '';

      if (!username) return res.json([]);
      if (username.length > 50) {
        return res.status(400).json({ message: 'Search query is too long.' });
      }

      const currentUserId = req.user?.id;
      let query = supabase
        .from('users')
        .select('id, username, email')
        .ilike('username', `%${username}%`)
        .limit(10);

      if (currentUserId && isUuidLike(currentUserId)) {
        query = query.neq('id', currentUserId);
      }

      const { data, error } = await query;
      if (error) throw error;

      return res.json(data || []);
    } catch (err) {
      return next(err);
    }
  });

  // PATCH /api/users/me - update current user's public profile.
  // Client-supplied ids are ignored; req.user.id is authoritative.
  router.patch('/me', async (req, res, next) => {
    try {
      const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      const avatarRaw = typeof req.body?.avatarUrl === 'string' ? req.body.avatarUrl.trim() : '';

      if (!username || username.length > 40) {
        return res.status(400).json({ message: 'Username must be between 1 and 40 characters.' });
      }

      let avatarUrl = null;
      if (avatarRaw) {
        try {
          const parsed = new URL(avatarRaw);
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
          avatarUrl = avatarRaw.slice(0, 2000);
        } catch {
          return res.status(400).json({ message: 'Avatar URL must be a valid http(s) URL.' });
        }
      }

      const { data: duplicate, error: dupErr } = await supabase
        .from('users')
        .select('id')
        .eq('username', username)
        .neq('id', req.user.id)
        .maybeSingle();
      if (dupErr) throw dupErr;
      if (duplicate) return res.status(409).json({ message: 'That username is already taken.' });

      const { data, error } = await supabase
        .from('users')
        .update({ username, avatar_url: avatarUrl, updated_at: new Date().toISOString() })
        .eq('id', req.user.id)
        .select('id, username, email, avatar_url')
        .single();
      if (error) throw error;

      // Issue a refreshed token so socket/UI identity matches the new username.
      const token = jwt.sign(
        { id: data.id, username: data.username, email: data.email, type: 'auth' },
        process.env.JWT_SECRET,
        { expiresIn: '7d' }
      );

      return res.json({ ...data, token });
    } catch (err) {
      return next(err);
    }
  });

  return router;
};
