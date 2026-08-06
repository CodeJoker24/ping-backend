const express = require("express");
const router = express.Router();

module.exports = (supabase) => {

  router.get("/search", async (req, res) => {
    try {
      const { username, currentUserId } = req.query;

      if (!username || username.trim() === "") {
        return res.json([]);
      }

   
      let query = supabase
        .from("users")
        .select("id, username, email")
        .ilike("username", `%${username}%`);

      
      if (currentUserId) {
        query = query.neq("id", currentUserId);
      }

      const { data, error } = await query.limit(10);

      if (error) throw error;

      return res.json(data || []);
    } catch (err) {
      console.error("User Search Error:", err.message);
      return res.status(500).json({ message: "Failed to search users." });
    }
  });

  return router;
};