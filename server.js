require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const server = http.createServer(app);

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);

app.use(cors({ origin: "*", credentials: true }));
app.use(express.json());

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const onlineUsers = new Map();

io.on("connection", (socket) => {
  console.log("New socket connected:", socket.id);

  socket.on("setup", (userData) => {
    if (userData?.id) {
      onlineUsers.set(userData.id, socket.id);
      socket.join(userData.id); 

      io.emit("online_users", Array.from(onlineUsers.keys()));
    }
  });

  socket.on("join_room", (roomId) => {
    socket.join(roomId);
  });


  socket.on("leave_room", (roomId) => {
    socket.leave(roomId);
    console.log(`Socket ${socket.id} left room: ${roomId}`);
  });

  socket.on("typing", ({ roomId, username }) => {
    socket.to(roomId).emit("user_typing", { username });
  });

  socket.on("stop_typing", ({ roomId, username }) => {
    socket.to(roomId).emit("user_stop_typing", { username });
  });

 
  socket.on("send_message", async ({ roomId, senderId, content }) => {
    try {
 
      const { data: channel } = await supabase
        .from("channels")
        .select("id")
        .eq("name", roomId)
        .maybeSingle();

     
      if (channel) {
        const { data: isMember } = await supabase
          .from("channel_members")
          .select("id")
          .eq("user_id", senderId)
          .eq("channel_id", channel.id)
          .maybeSingle();

        if (!isMember) {
          console.log(`User ${senderId} attempted to post in #${roomId} without membership.`);
          return;
        }
      }

    
      const { data: newMsg, error } = await supabase
        .from("messages")
        .insert([{ room_id: roomId, sender_id: senderId, content }])
        .select("*, sender:users(username), reactions(*)")
        .single();

      if (error) throw error;

      io.in(roomId).emit("receive_message", newMsg);
    } catch (err) {
      console.error("Socket Message Error:", err.message);
    }
  });

  socket.on("edit_message", async ({ messageId, content, roomId }) => {
    try {
      const { data: updatedMsg, error } = await supabase
        .from("messages")
        .update({ content, is_edited: true })
        .eq("id", messageId)
        .select("*, sender:users(username), reactions(*)")
        .single();

      if (error) throw error;

      io.in(roomId).emit("message_edited", updatedMsg);
    } catch (err) {
      console.error("Socket Edit Error:", err.message);
    }
  });

  socket.on("delete_message", async ({ messageId, roomId }) => {
    try {
      const { error } = await supabase.from("messages").delete().eq("id", messageId);
      if (error) throw error;

      io.in(roomId).emit("message_deleted", { messageId });
    } catch (err) {
      console.error("Socket Delete Error:", err.message);
    }
  });

  socket.on("toggle_reaction", async ({ messageId, userId, emoji, roomId }) => {
    try {
      const { data: existing } = await supabase
        .from("reactions")
        .select("*")
        .eq("message_id", messageId)
        .eq("user_id", userId)
        .eq("emoji", emoji)
        .single();

      if (existing) {
        await supabase.from("reactions").delete().eq("id", existing.id);
      } else {
        await supabase.from("reactions").insert([{ message_id: messageId, user_id: userId, emoji }]);
      }

      const { data: reactions } = await supabase
        .from("reactions")
        .select("*")
        .eq("message_id", messageId);

      io.in(roomId).emit("reaction_updated", { messageId, reactions: reactions || [] });
    } catch (err) {
      console.error("Socket Reaction Error:", err.message);
    }
  });

  socket.on("disconnect", () => {
    for (let [userId, socketId] of onlineUsers.entries()) {
      if (socketId === socket.id) {
        onlineUsers.delete(userId);
        break;
      }
    }
    io.emit("online_users", Array.from(onlineUsers.keys()));
  });
});

app.use("/api/auth", require("./routes/auth_routes"));
app.use('/api/password', require('./routes/password_routes'));
app.use("/api/users", require("./routes/user_routes")(supabase));
app.use("/api/channels", require("./routes/channel_routes")(supabase, io));
app.use("/api/groups", require("./routes/group_routes")(supabase, io));
app.use("/api/friends", require("./routes/friend_routes")(supabase, io));
app.use("/api/messages", require("./routes/message_routes")(supabase));

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});