const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createClient } = require('@supabase/supabase-js');

// Initialize Supabase
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

const JWT_SECRET = process.env.JWT_SECRET;

// =============================================================
// POST /api/password/forgot-password - Send Reset Email via Brevo REST API
// =============================================================
router.post('/forgot-password', async (req, res) => {
  try {
    const { email, clientUrl } = req.body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required.' });
    }

    // Check if user exists in Supabase
    const { data: user, error: fetchError } = await supabase
      .from('users')
      .select('id, email, username')
      .eq('email', email)
      .maybeSingle();

    if (fetchError || !user) {
      return res.status(200).json({
        message: `If an account with ${email} exists, a reset link has been sent.`,
      });
    }

    // Generate 15-minute reset token
    const resetToken = jwt.sign(
      { id: user.id, type: 'password_reset' },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    const resetLink = `${clientUrl || 'http://localhost:5173'}/reset-password#access_token=${resetToken}`;

    // Send email using native fetch to Brevo's REST API endpoint
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'api-key': process.env.BREVO_API_KEY,
      },
      body: JSON.stringify({
        sender: {
          name: 'Ping App',
          email: process.env.EMAIL_USER || 'noreply@pingapp.com',
        },
        to: [{ email: user.email, name: user.username || 'User' }],
        subject: 'Reset Your Password - Ping',
        htmlContent: `
          <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; background-color: #0f172a; color: #f8fafc; padding: 30px; border-radius: 16px;">
            <h2 style="color: #818cf8; margin-top: 0;">Password Reset Request</h2>
            <p style="font-size: 14px; color: #94a3b8; line-height: 1.5;">
              Hi <strong>${user.username || 'there'}</strong>,<br/><br/>
              You requested to reset your password. Click the button below to set a new password. This link is valid for <strong>15 minutes</strong>.
            </p>
            <div style="text-align: center; margin: 30px 0;">
              <a href="${resetLink}" style="background-color: #6366f1; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block;">
                Reset Password
              </a>
            </div>
            <p style="font-size: 12px; color: #64748b; text-align: center;">
              If you didn't request this, you can safely ignore this email.
            </p>
          </div>
        `,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      console.error('Brevo API Error Details:', errorData);
      throw new Error(`Brevo HTTP error! status: ${response.status}`);
    }

    return res.status(200).json({
      message: `A password reset link has been sent to ${email}.`,
    });
  } catch (error) {
    console.error('Forgot Password Email Error:', error);
    return res.status(500).json({ message: 'Failed to send password reset email.' });
  }
});

// =============================================================
// POST /api/password/reset-password - Update User Password
// =============================================================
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

    if (updateError) throw updateError;

    return res.status(200).json({ message: 'Password updated successfully!' });
  } catch (error) {
    console.error('Reset Password Error:', error.message);
    return res.status(500).json({ message: 'Failed to update password.' });
  }
});

module.exports = router;