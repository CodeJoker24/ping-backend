const express = require("express");
const router = express.Router();

module.exports = (supabase, io) => {
  
  router.get("/", async (req, res) => {
    try {
      const { userId } = req.query;

      if (userId) {
  
        const { data: memberRows, error: memberErr } = await supabase
          .from("channel_members")
          .select("channel_id, channels(*)")
          .eq("user_id", userId);

        if (memberErr) throw memberErr;

      
        const userChannels = memberRows
          ? memberRows.map((m) => m.channels).filter(Boolean)
          : [];

        return res.json(userChannels);
      }

      const { data, error } = await supabase
        .from("channels")
        .select("*")
        .order("created_at", { ascending: true });

      if (error) throw error;
      return res.json(data);
    } catch (err) {
      console.error("Error fetching channels:", err);
      return res.status(500).json({ message: "Failed to fetch channels." });
    }
  });

  router.post("/create", async (req, res) => {
    try {
      const { name, description, createdBy } = req.body;
      const cleanName = name.toLowerCase().replace(/\s+/g, '-');

 
      const { data, error } = await supabase
        .from("channels")
        .insert([{ name: cleanName, description, created_by: createdBy }])
        .select()
        .single();

      if (error) {
        if (error.code === '23505') return res.status(400).json({ message: "Channel name already exists." });
        throw error;
      }

      if (data && createdBy) {
        await supabase
          .from("channel_members")
          .insert([{ user_id: createdBy, channel_id: data.id }]);
      }

      io.emit("channel_created", data);
      return res.status(201).json(data);
    } catch (err) {
      console.error("Error creating channel:", err);
      return res.status(500).json({ message: "Failed to create channel." });
    }
  });

  return router;
};