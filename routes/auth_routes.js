const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const supabase = require('../lib/db');
const { validateRegister, validateLogin } = require('../middleware/validate');
const logger = require('../lib/logger');

function signAuthToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, email: user.email, type: 'auth' },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
}

/**
 * First-run onboarding: make sure every account has a place to talk.
 * Idempotent, safe to call on both register and login (backfills older accounts).
 * Never blocks auth if it fails.
 */
async function ensureGeneralMembership(userId) {
  if (!userId) return;
  try {
    let { data: channel, error } = await supabase
      .from('channels')
      .select('id')
      .eq('name', 'general')
      .maybeSingle();
    if (error) throw error;

    if (!channel) {
      const created = await supabase
        .from('channels')
        .insert([{ name: 'general', description: 'General discussion' }])
        .select('id')
        .maybeSingle();
      if (created.error) throw created.error;
      channel = created.data;
    }
    if (!channel?.id) return;

    const { error: memberError } = await supabase
      .from('channel_members')
      .upsert([{ channel_id: channel.id, user_id: userId, role: 'member' }], {
        onConflict: 'channel_id,user_id',
      });
    if (memberError) throw memberError;
  } catch (err) {
    logger.warn('Could not add user to #general', {
      code: err?.code,
      message: err?.message,
    });
  }
}

// POST /api/auth/register - Register a new user
router.post('/register', validateRegister, async (req, res, next) => {
  try {
    const username = String(req.body.username).trim();
    const email = String(req.body.email).trim().toLowerCase();
    const password = String(req.body.password);

    // Check for existing user by email or username
    const { data: existingUser, error: checkError } = await supabase
      .from('users')
      .select('id')
      .or(`email.eq.${email},username.eq.${username}`)
      .maybeSingle();

    if (checkError) throw checkError;
    if (existingUser) {
      return res.status(400).json({ message: 'Username or Email is already registered.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const { data: newUser, error: insertError } = await supabase
      .from('users')
      .insert([{ username, email, password_hash: hashedPassword }])
      .select('id, username, email')
      .single();

    if (insertError) throw insertError;

    await ensureGeneralMembership(newUser.id);

    const token = signAuthToken(newUser);

    return res.status(201).json({
      message: 'User registered successfully!',
      token,
      user: newUser,
    });
  } catch (error) {
    logger.error('Registration error', error);
    return next(error);
  }
});

// POST /api/auth/login - Log in an existing user
router.post('/login', validateLogin, async (req, res, next) => {
  try {
    const email = String(req.body.email).trim().toLowerCase();
    const password = String(req.body.password);

    const { data: user, error: fetchError } = await supabase
      .from('users')
      .select('id, username, email, password_hash')
      .eq('email', email)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!user || !user.password_hash) {
      return res.status(400).json({ message: 'Invalid email or password.' });
    }

    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) {
      return res.status(400).json({ message: 'Invalid email or password.' });
    }

    // Backfill older accounts that were created before onboarding existed.
    await ensureGeneralMembership(user.id);

    const token = signAuthToken(user);

    return res.status(200).json({
      message: 'Login successful!',
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
      },
    });
  } catch (error) {
    logger.error('Login error', error);
    return next(error);
  }
});

module.exports = router;
