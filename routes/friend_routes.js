const express = require("express");
const router = express.Router(); // <-- THIS WAS MISSING AT THE TOP

module.exports = (supabase) => {
  // Fetch user friends/contacts
  router.get("/:userId", async (req, res) => {
    try {
      const { userId } = req.params;
      
      const { data, error } = await supabase
        .from("friends")
        .select("user_id, friend_id, user:users!friends_user_id_fkey(id, username, email), friend:users!friends_friend_id_fkey(id, username, email)")
        .or(`user_id.eq.${userId},friend_id.eq.${userId}`);

      if (error) throw error;

      // Extract unique friends
      const friendsMap = new Map();
      data.forEach((row) => {
        const f = row.user_id === userId ? row.friend : row.user;
        if (f && f.id !== userId) {
          friendsMap.set(f.id, f);
        }
      });

      return res.json(Array.from(friendsMap.values()));
    } catch (err) {
      console.error("Fetch Friends Error:", err.message);
      return res.status(500).json({ message: "Failed to fetch friends." });
    }
  });

  // Add a friend
  router.post("/add", async (req, res) => {
    try {
      const { userId, friendId } = req.body;
      if (userId === friendId) {
        return res.status(400).json({ message: "You cannot add yourself." });
      }

      const { error } = await supabase
        .from("friends")
        .insert([{ user_id: userId, friend_id: friendId }]);

      if (error) {
        if (error.code === '23505') return res.status(400).json({ message: "Already in contacts." });
        throw error;
      }

      return res.status(201).json({ message: "Friend added successfully." });
    } catch (err) {
      console.error("Add Friend Error:", err.message);
      return res.status(500).json({ message: "Failed to add friend." });
    }
  });

  return router;
};