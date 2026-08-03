const express = require("express");
const router = express.Router();

module.exports = (supabase) => {
  
  router.get("/:roomId", async (req, res) => {
    try {
      const { roomId } = req.params;

      const { data: messages, error } = await supabase
        .from("messages")
        .select("*, sender:users(username), reactions(*)")
        .eq("room_id", roomId)
        .order("created_at", { ascending: true })
        .limit(50);

      if (error) throw error;
      return res.json(messages || []);
    } catch (err) {
      console.error("Fetch Messages Error:", err.message);
      return res.status(500).json({ message: "Failed to load message history." });
    }
  });

  return router;
};