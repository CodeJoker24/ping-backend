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
      console.error("Fetch Groups Error:", err.message);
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
      const memberInserts = allMembers.map((userId) => ({
        group_id: newGroup.id,
        user_id: userId,
        role: userId === createdBy ? "admin" : "member"
      }));

      const { error: memberInsertErr } = await supabase
        .from("group_members")
        .insert(memberInserts);

      if (memberInsertErr) throw memberInsertErr;

      
      const { data: fullGroup } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .eq("id", newGroup.id)
        .single();

    
      if (io) {
        allMembers.forEach((mId) => {
          io.to(mId).emit("group_created", fullGroup);
        });
      }

      return res.status(201).json(fullGroup);
    } catch (err) {
      console.error("Create Group Error:", err.message);
      return res.status(500).json({ message: "Failed to create group." });
    }
  });

  // 3. Promote member to admin
  router.post("/promote", async (req, res) => {
    try {
      const { groupId, userId, adminId } = req.body;

      // Check if requester is admin
      const { data: adminCheck } = await supabase
        .from("group_members")
        .select("role")
        .eq("group_id", groupId)
        .eq("user_id", adminId)
        .single();

      if (!adminCheck || adminCheck.role !== "admin") {
        return res.status(403).json({ message: "Only admins can promote members." });
      }

      const { error } = await supabase
        .from("group_members")
        .update({ role: "admin" })
        .eq("group_id", groupId)
        .eq("user_id", userId);

      if (error) throw error;

      const { data: updatedGroup } = await supabase
        .from("groups")
        .select("*, group_members(*, user:users(id, username, email))")
        .eq("id", groupId)
        .single();

      if (io && updatedGroup?.group_members) {
        updatedGroup.group_members.forEach((m) => {
          io.to(m.user_id).emit("group_updated", updatedGroup);
        });
      }

      return res.json(updatedGroup);
    } catch (err) {
      console.error("Promote Error:", err.message);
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

      
      await supabase.from("group_members").delete().eq("group_id", groupId);
      const { error } = await supabase.from("groups").delete().eq("id", groupId);

      if (error) throw error;

      
      if (io && members) {
        members.forEach((m) => {
          io.to(m.user_id).emit("group_deleted", { groupId });
        });
      }

      return res.json({ message: "Group deleted successfully." });
    } catch (err) {
      console.error("Delete Group Error:", err.message);
      return res.status(500).json({ message: "Failed to delete group." });
    }
  });

  return router;
};