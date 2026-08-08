const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

const JWT_SECRET = process.env.JWT_SECRET;


const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true, 
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
  tls: {
    rejectUnauthorized: false,
  },
});

router.post('/forgot-password', async (req, res) => {
  try {
    const { email, clientUrl } = req.body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required.' });
    }

    const { data: user } = await supabase
      .from('users')
      .select('id, email, username')
      .eq('email', email)
      .maybeSingle();

    if (!user) {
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

    await transporter.sendMail({
      from: `"Ping App" <${process.env.EMAIL_USER}>`,
      to: user.email,
      subject: 'Reset Your Password - Ping',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; background-color: #0f172a; color: #f8fafc; padding: 30px; border-radius: 16px;">
          <h2 style="color: #818cf8; margin-top: 0;">Password Reset Request</h2>
          <p style="font-size: 14px; color: #94a3b8; line-height: 1.5;">
            Hi <strong>${user.username || 'there'}</strong>,<br/><br/>
            You requested to reset your password. Click the button below to set a new password. This link is valid for 15 minutes.
          </p>
          <div style="text-align: center; margin: 30px 0;">
            <a href="${resetLink}" style="background-color: #6366f1; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block;">
              Reset Password
            </a>
          </div>
        </div>
      `,
    });

    return res.status(200).json({
      message: `A password reset link has been sent to ${email}.`,
    });
  } catch (error) {
    console.error('Forgot Password Email Error:', error);
    return res.status(500).json({ message: 'Failed to send password reset email.' });
  }
});


module.exports = router;