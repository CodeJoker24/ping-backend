const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);


const JWT_SECRET = process.env.JWT_SECRET;

router.post('/forgot-password', async (req, res) => {
  try {
    const { email, clientUrl } = req.body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required.' });
    }


    const { data: user, error: fetchError } = await supabase
      .from('users')
      .select('id, email')
      .eq('email', email)
      .maybeSingle();

    if (fetchError || !user) {
   
      return res.status(200).json({
        message: `If an account with ${email} exists, a reset link has been sent.`,
      });
    }

    const resetToken = jwt.sign(
      { id: user.id, type: 'password_reset' },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

 
    const resetLink = `${clientUrl || 'http://localhost:5173'}/reset-password#access_token=${resetToken}`;

    console.log(`Password reset link for ${email}: ${resetLink}`);

    return res.status(200).json({
      message: `A password reset link has been sent to ${email}.`,
      resetLink, 
    });
  } catch (error) {
    console.error('Forgot Password Error:', error.message);
    return res.status(500).json({ message: 'Failed to process password reset request.' });
  }
});


router.post('/reset-password', async (req, res) => {
  try {
    const { accessToken, newPassword } = req.body;

    if (!accessToken || !newPassword) {
      return res.status(400).json({ message: 'Access token and new password are required.' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters long.' });
    }


    let decoded;
    try {
      decoded = jwt.verify(accessToken, JWT_SECRET);
    } catch (err) {
      return res.status(400).json({ message: 'Invalid or expired password reset link.' });
    }

    if (decoded.type !== 'password_reset') {
      return res.status(400).json({ message: 'Invalid reset token format.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    
    const { error: updateError } = await supabase
      .from('users')
      .update({ password_hash: hashedPassword })
      .eq('id', decoded.id);

    if (updateError) {
      throw updateError;
    }

    return res.status(200).json({ message: 'Password updated successfully!' });
  } catch (error) {
    console.error('Reset Password Error:', error.message);
    return res.status(500).json({ message: 'Failed to update password.' });
  }
});

module.exports = router;