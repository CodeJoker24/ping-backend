const express = require('express');
const router = express.Router();
const { validateGroupCreate, isUuidLike } = require('../middleware/validate');

module.exports = (supabase, io) => {
  // GET /api/groups/:userId
  // Back-compat: the URL includes userId, but the authenticated user is the source of truth.
  router.get('/:userId', async (req, res, next) => {
    try {
      const authUserId = req.user.id;
      const { userId } = req.params;
      if (userId !== authUserId) {
        return res.status(403).json({ message: 'You can only view your own groups.' });
      }

      const { data: memberRows, error: memberErr } = await supabase
        .from('group_members')
        .select('group_id, role')
        .eq('user_id', authUserId);

      if (memberErr) throw memberErr;
      if (!memberRows || memberRows.length === 0) return res.json([]);

      const groupIds = memberRows.map((r) => r.group_id);
      const { data: groups, error: groupErr } = await supabase
        .from('groups')
        .select('*, group_members(*, user:users(id, username, email))')
        .in('id', groupIds);

      if (groupErr) throw groupErr;
      return res.json(groups || []);
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/groups/create
  router.post('/create', validateGroupCreate, async (req, res, next) => {
    try {
      const createdBy = req.user.id; // never trust client-supplied creator
      const name = String(req.body.name).trim();
      const description = typeof req.body.description === 'string' ? req.body.description.trim() : null;
      const memberIds = Array.isArray(req.body.memberIds) ? req.body.memberIds.filter(isUuidLike) : [];

      const { data: newGroup, error: groupErr } = await supabase
        .from('groups')
        .insert([{ name, description, created_by: createdBy }])
        .select()
        .single();

      if (groupErr) throw groupErr;

      const allMembers = Array.from(new Set([createdBy, ...memberIds]));
      const memberInserts = allMembers.map((userId) => ({
        group_id: newGroup.id,
        user_id: userId,
        role: userId === createdBy ? 'admin' : 'member',
      }));

      const { error: memberInsertErr } = await supabase
        .from('group_members')
        .insert(memberInserts);

      if (memberInsertErr) throw memberInsertErr;

      const { data: fullGroup, error: fullErr } = await supabase
        .from('groups')
        .select('*, group_members(*, user:users(id, username, email))')
        .eq('id', newGroup.id)
        .single();
      if (fullErr) throw fullErr;

      if (io) {
        allMembers.forEach((mId) => io.to(mId).emit('group_created', fullGroup));
      }

      return res.status(201).json(fullGroup);
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/groups/:groupId/members (auth + membership required)
  router.get('/:groupId/members/list', async (req, res, next) => {
    try {
      const { groupId } = req.params;
      const userId = req.user.id;
      if (!isUuidLike(groupId)) return res.status(400).json({ message: 'Invalid group id.' });

      const { data: membership, error: membershipError } = await supabase
        .from('group_members')
        .select('role')
        .eq('group_id', groupId)
        .eq('user_id', userId)
        .maybeSingle();
      if (membershipError) throw membershipError;
      if (!membership) return res.status(403).json({ message: 'You are not a member of this group.' });

      const { data: members, error } = await supabase
        .from('group_members')
        .select('user_id, role, user:users(id, username, email)')
        .eq('group_id', groupId)
        .order('created_at', { ascending: true });
      if (error) throw error;

      return res.json((members || []).map((m) => ({ ...m.user, role: m.role })));
    } catch (err) {
      return next(err);
    }
  });

  // Also support GET /api/groups/:groupId/members (common REST shape).
  router.get('/:groupId/members', async (req, res, next) => {
    // Delegate by reusing handler logic
    req.url = req.url; // no-op
    try {
      const { groupId } = req.params;
      const userId = req.user.id;
      if (!isUuidLike(groupId)) return res.status(400).json({ message: 'Invalid group id.' });

      const { data: membership, error: membershipError } = await supabase
        .from('group_members')
        .select('role')
        .eq('group_id', groupId)
        .eq('user_id', userId)
        .maybeSingle();
      if (membershipError) throw membershipError;
      if (!membership) return res.status(403).json({ message: 'You are not a member of this group.' });

      const { data: members, error } = await supabase
        .from('group_members')
        .select('user_id, role, user:users(id, username, email)')
        .eq('group_id', groupId)
        .order('created_at', { ascending: true });
      if (error) throw error;

      return res.json((members || []).map((m) => ({ ...m.user, role: m.role })));
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/groups/promote
  router.post('/promote', async (req, res, next) => {
    try {
      const adminId = req.user.id; // ignore client-supplied adminId
      const { groupId, userId } = req.body || {};
      if (!isUuidLike(groupId) || !isUuidLike(userId)) {
        return res.status(400).json({ message: 'groupId and userId are required.' });
      }

      const { data: adminCheck, error: adminErr } = await supabase
        .from('group_members')
        .select('role')
        .eq('group_id', groupId)
        .eq('user_id', adminId)
        .maybeSingle();
      if (adminErr) throw adminErr;
      if (!adminCheck || adminCheck.role !== 'admin') {
        return res.status(403).json({ message: 'Only admins can promote members.' });
      }

      const { data: target, error: targetErr } = await supabase
        .from('group_members')
        .select('id')
        .eq('group_id', groupId)
        .eq('user_id', userId)
        .maybeSingle();
      if (targetErr) throw targetErr;
      if (!target) return res.status(404).json({ message: 'Member not found in this group.' });

      const { error } = await supabase
        .from('group_members')
        .update({ role: 'admin' })
        .eq('group_id', groupId)
        .eq('user_id', userId);
      if (error) throw error;

      const { data: updatedGroup, error: fetchErr } = await supabase
        .from('groups')
        .select('*, group_members(*, user:users(id, username, email))')
        .eq('id', groupId)
        .single();
      if (fetchErr) throw fetchErr;

      if (io && updatedGroup?.group_members) {
        updatedGroup.group_members.forEach((m) => io.to(m.user_id).emit('group_updated', updatedGroup));
      }

      return res.json(updatedGroup);
    } catch (err) {
      return next(err);
    }
  });

  // DELETE /api/groups/:groupId
  router.delete('/:groupId', async (req, res, next) => {
    try {
      const adminId = req.user.id; // ignore client-supplied adminId
      const { groupId } = req.params;
      if (!isUuidLike(groupId)) return res.status(400).json({ message: 'Invalid group id.' });

      const { data: adminCheck, error: adminErr } = await supabase
        .from('group_members')
        .select('role')
        .eq('group_id', groupId)
        .eq('user_id', adminId)
        .maybeSingle();
      if (adminErr) throw adminErr;
      if (!adminCheck || adminCheck.role !== 'admin') {
        return res.status(403).json({ message: 'Only admins can delete this group.' });
      }

      const { data: members, error: membersErr } = await supabase
        .from('group_members')
        .select('user_id')
        .eq('group_id', groupId);
      if (membersErr) throw membersErr;

      const { error: deleteMembersErr } = await supabase
        .from('group_members')
        .delete()
        .eq('group_id', groupId);
      if (deleteMembersErr) throw deleteMembersErr;

      const { error } = await supabase.from('groups').delete().eq('id', groupId);
      if (error) throw error;

      if (io && members) {
        members.forEach((m) => io.to(m.user_id).emit('group_deleted', { groupId }));
      }

      return res.json({ message: 'Group deleted successfully.' });
    } catch (err) {
      return next(err);
    }
  });

  return router;
};
