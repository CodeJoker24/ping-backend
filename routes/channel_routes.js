const express = require("express");
const router = express.Router();

module.exports = (supabase, io) => {
  router.get("/", async (req, res) => {
    try {
      const { data, error } = await supabase.from("channels").select("*").order("created_at", { ascending: true });
      if (error) throw error;
      return res.json(data);
    } catch (err) {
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

      io.emit("channel_created", data);
      return res.status(201).json(data);
    } catch (err) {
      return res.status(500).json({ message: "Failed to create channel." });
    }
  });

  return router;
};