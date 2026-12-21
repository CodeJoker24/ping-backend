const express = require('express');
const router = express.Router();
const { validateFriendAdd, isUuidLike } = require('../middleware/validate');

module.exports = (supabase, io) => {
  // GET /api/friends/:userId
  // Back-compat URL param is accepted but must match the authenticated user.
  router.get('/:userId', async (req, res, next) => {
    try {
      const authUserId = req.user.id;
      const { userId } = req.params;
      if (userId !== authUserId) {
        return res.status(403).json({ message: 'You can only view your own friends.' });
      }

      const { data, error } = await supabase
        .from('friends')
        .select('user_id, friend_id, user:users!friends_user_id_fkey(id, username, email), friend:users!friends_friend_id_fkey(id, username, email)')
        .or(`user_id.eq.${authUserId},friend_id.eq.${authUserId}`);
      if (error) throw error;

      const friendsMap = new Map();
      (data || []).forEach((row) => {
        const f = row.user_id === authUserId ? row.friend : row.user;
        if (f && f.id !== authUserId) friendsMap.set(f.id, f);
      });

      return res.json(Array.from(friendsMap.values()));
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/friends/add
  router.post('/add', validateFriendAdd, async (req, res, next) => {
    try {
      const authUserId = req.user.id;
      const userId = req.body.userId;
      const friendId = req.body.friendId;

      // Never trust client-supplied userId.
      if (userId !== authUserId) {
        return res.status(403).json({ message: 'You can only add friends for your own account.' });
      }
      if (friendId === authUserId) {
        return res.status(400).json({ message: 'You cannot add yourself.' });
      }

      // Ensure target user exists.
      const { data: target, error: targetErr } = await supabase
        .from('users')
        .select('id')
        .eq('id', friendId)
        .maybeSingle();
      if (targetErr) throw targetErr;
      if (!target) return res.status(404).json({ message: 'User not found.' });

      // Prevent duplicate in either direction.
      const { data: existing, error: existingErr } = await supabase
        .from('friends')
        .select('id')
        .or(`and(user_id.eq.${authUserId},friend_id.eq.${friendId}),and(user_id.eq.${friendId},friend_id.eq.${authUserId})`)
        .maybeSingle();
      if (existingErr) throw existingErr;
      if (existing) return res.status(400).json({ message: 'Already in contacts.' });

      const { error } = await supabase
        .from('friends')
        .insert([{ user_id: authUserId, friend_id: friendId }]);

      if (error) {
        if (error.code === '23505') return res.status(400).json({ message: 'Already in contacts.' });
        throw error;
      }

      if (io) {
        io.to(authUserId).emit('friend_added', { userId: authUserId, friendId });
        io.to(friendId).emit('friend_added', { userId: authUserId, friendId });
      }

      return res.status(201).json({ message: 'Friend added successfully.' });
    } catch (err) {
      return next(err);
    }
  });

  return router;
};
