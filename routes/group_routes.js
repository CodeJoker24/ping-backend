const express = require("express");
const router = express.Router();

module.exports = (supabase, io) => {
  router.get("/:userId", async (req, res) => {
    try {
      const { userId } = req.params;

      const { data: memberRows, error: memberErr } = await supabase
        .from("group_members")
        .select("group_id, role")
        .eq("user_id", userId);

      if (memberErr) throw memberErr;

      if (!memberRows || memberRows.length === 0) {
        return res.json([]);
      }

      const groupIds = memberRows.map((r) => r.group_id);

      const { data: groups, error: groupErr } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .in("id", groupIds);

      if (groupErr) throw groupErr;

      return res.json(groups || []);
    } catch (err) {
      return res.status(500).json({ message: "Failed to fetch groups." });
    }
  });

  router.post("/create", async (req, res) => {
    try {
      const { name, description, createdBy, memberIds = [] } = req.body;

      const { data: newGroup, error: groupErr } = await supabase
        .from("groups")
        .insert([{ name, description, created_by: createdBy }])
        .select()
        .single();

      if (groupErr) throw groupErr;

      const allMembers = Array.from(new Set([createdBy, ...memberIds]));
      const memberRows = allMembers.map((userId) => ({
        group_id: newGroup.id,
        user_id: userId,
        role: userId === createdBy ? "admin" : "member"
      }));

      const { error: memberErr } = await supabase
        .from("group_members")
        .insert(memberRows);

      if (memberErr) throw memberErr;

      const { data: fullGroup } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .eq("id", newGroup.id)
        .single();

      allMembers.forEach((memberId) => {
        io.to(memberId).emit("added_to_group", fullGroup || newGroup);
      });

      return res.status(201).json(fullGroup || newGroup);
    } catch (err) {
      return res.status(500).json({ message: "Failed to create group." });
    }
  });

  router.post("/:groupId/add-members", async (req, res) => {
    try {
      const { groupId } = req.params;
      const { adminId, memberIds = [] } = req.body;

      const { data: adminCheck } = await supabase
        .from("group_members")
        .select("role")
        .eq("group_id", groupId)
        .eq("user_id", adminId)
        .single();

      if (!adminCheck || adminCheck.role !== "admin") {
        return res.status(403).json({ message: "Only group admins can add members." });
      }

      const rowsToInsert = memberIds.map((userId) => ({
        group_id: groupId,
        user_id: userId,
        role: "member"
      }));

      const { error } = await supabase.from("group_members").insert(rowsToInsert);
      if (error) throw error;

      const { data: updatedGroup } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .eq("id", groupId)
        .single();

      updatedGroup.group_members.forEach((m) => {
        io.to(m.user_id).emit("group_updated", updatedGroup);
      });

      return res.json(updatedGroup);
    } catch (err) {
      return res.status(500).json({ message: "Failed to add members." });
    }
  });

  router.post("/:groupId/remove-member", async (req, res) => {
    try {
      const { groupId } = req.params;
      const { adminId, targetUserId } = req.body;

      const { data: adminCheck } = await supabase
        .from("group_members")
        .select("role")
        .eq("group_id", groupId)
        .eq("user_id", adminId)
        .single();

      if (!adminCheck || adminCheck.role !== "admin") {
        return res.status(403).json({ message: "Only group admins can remove members." });
      }

      const { error } = await supabase
        .from("group_members")
        .delete()
        .eq("group_id", groupId)
        .eq("user_id", targetUserId);

      if (error) throw error;

      io.to(targetUserId).emit("removed_from_group", { groupId });

      const { data: updatedGroup } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .eq("id", groupId)
        .single();

      if (updatedGroup && updatedGroup.group_members) {
        updatedGroup.group_members.forEach((m) => {
          io.to(m.user_id).emit("group_updated", updatedGroup);
        });
      }

      return res.json({ message: "Member removed successfully." });
    } catch (err) {
      return res.status(500).json({ message: "Failed to remove member." });
    }
  });

  router.post("/:groupId/make-admin", async (req, res) => {
    try {
      const { groupId } = req.params;
      const { adminId, targetUserId } = req.body;

      const { data: adminCheck } = await supabase
        .from("group_members")
        .select("role")
        .eq("group_id", groupId)
        .eq("user_id", adminId)
        .single();

      if (!adminCheck || adminCheck.role !== "admin") {
        return res.status(403).json({ message: "Only admins can promote other members." });
      }

      const { error } = await supabase
        .from("group_members")
        .update({ role: "admin" })
        .eq("group_id", groupId)
        .eq("user_id", targetUserId);

      if (error) throw error;

      const { data: updatedGroup } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .eq("id", groupId)
        .single();

      updatedGroup.group_members.forEach((m) => {
        io.to(m.user_id).emit("group_updated", updatedGroup);
      });

      return res.json(updatedGroup);
    } catch (err) {
      return res.status(500).json({ message: "Failed to promote member." });
    }
  });

  router.delete("/:groupId", async (req, res) => {
    try {
      const { groupId } = req.params;
      const { adminId } = req.body;

      const { data: adminCheck } = await supabase
        .from("group_members")
        .select("role")
        .eq("group_id", groupId)
        .eq("user_id", adminId)
        .single();

      if (!adminCheck || adminCheck.role !== "admin") {
        return res.status(403).json({ message: "Only admins can delete this group." });
      }

      const { data: members } = await supabase
        .from("group_members")
        .select("user_id")
        .eq("group_id", groupId);

      const { error } = await supabase.from("groups").delete().eq("id", groupId);
      if (error) throw error;

      if (members) {
        members.forEach((m) => {
          io.to(m.user_id).emit("group_deleted", { groupId });
        });
      }

      return res.json({ message: "Group deleted successfully." });
    } catch (err) {
      return res.status(500).json({ message: "Failed to delete group." });
    }
  });

  return router;
};