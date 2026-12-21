const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const supabase = require('../lib/db');
const { validateForgotPassword, validateResetPassword } = require('../middleware/validate');
const logger = require('../lib/logger');

const JWT_SECRET = process.env.JWT_SECRET;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function getClientResetBaseUrl(clientUrl) {
  // Only allow http/https URLs; fall back to localhost dev URL.
  const fallback = 'http://localhost:5173';
  if (typeof clientUrl !== 'string' || !clientUrl.trim()) return fallback;
  try {
    const url = new URL(clientUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    // Use origin only to avoid open-redirect style abuse in emails.
    return url.origin;
  } catch {
    return fallback;
  }
}

async function recordResetToken(userId, token) {
  // Store only a hash of the token. This makes the token single-use when the
  // password_reset_tokens table exists (see schema.sql). If the table is not
  // present yet, we log and continue so password reset still works.
  try {
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const { error } = await supabase
      .from('password_reset_tokens')
      .insert([{ user_id: userId, token_hash: tokenHash, expires_at: expiresAt }]);
    if (error) throw error;
  } catch (err) {
    // Missing table or insert issue should not leak account existence.
    logger.warn('Password reset token was not recorded (table may be missing)', { error: err.message });
  }
}

async function consumeResetToken(userId, token) {
  // Returns true if token is acceptable. If table doesn't exist, we accept the
  // JWT-based token (backwards compatible) but still require valid JWT type/exp.
  try {
    const tokenHash = sha256(token);
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from('password_reset_tokens')
      .select('id, used_at, expires_at')
      .eq('user_id', userId)
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (error) {
      // Table missing or unavailable: fall back to JWT-only validation.
      logger.warn('Password reset token store unavailable; falling back to JWT-only validation', { error: error.message });
      return { ok: true, mode: 'jwt-only' };
    }

    if (!data) return { ok: false, reason: 'not-found' };
    if (data.used_at) return { ok: false, reason: 'used' };
    if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) return { ok: false, reason: 'expired' };

    const { error: updateError } = await supabase
      .from('password_reset_tokens')
      .update({ used_at: nowIso })
      .eq('id', data.id)
      .is('used_at', null);

    if (updateError) throw updateError;
    return { ok: true, mode: 'single-use' };
  } catch (err) {
    logger.warn('Password reset token consume failed; falling back to JWT-only validation', { error: err.message });
    return { ok: true, mode: 'jwt-only' };
  }
}

// POST /api/password/forgot-password - Send Reset Email via Brevo REST API
router.post('/forgot-password', validateForgotPassword, async (req, res, next) => {
  try {
    const email = String(req.body.email).trim().toLowerCase();
    const clientUrl = req.body.clientUrl;

    const { data: user, error: fetchError } = await supabase
      .from('users')
      .select('id, email, username')
      .eq('email', email)
      .maybeSingle();

    if (fetchError) throw fetchError;

    // Always return the same generic message to avoid account enumeration.
    const genericMessage = { message: `If an account with ${email} exists, a reset link has been sent.` };
    if (!user) return res.status(200).json(genericMessage);

    const resetToken = jwt.sign(
      { id: user.id, type: 'password_reset' },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    await recordResetToken(user.id, resetToken);

    const baseUrl = getClientResetBaseUrl(clientUrl);
    const resetLink = `${baseUrl}/reset-password#access_token=${encodeURIComponent(resetToken)}`;

    const apiKey = process.env.BREVO_API_KEY;
    if (!apiKey) {
      logger.error('BREVO_API_KEY is not configured; cannot send password reset email');
      return res.status(500).json({ message: 'Password reset email is not configured.' });
    }

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'api-key': apiKey,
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
      const errorData = await response.json().catch(() => ({}));
      logger.error('Brevo API error while sending password reset email', { status: response.status, error: errorData });
      return res.status(500).json({ message: 'Failed to send password reset email.' });
    }

    return res.status(200).json(genericMessage);
  } catch (error) {
    logger.error('Forgot password error', error);
    return next(error);
  }
});

// POST /api/password/reset-password - Update User Password
router.post('/reset-password', validateResetPassword, async (req, res, next) => {
  try {
    const { accessToken, newPassword } = req.body;

    let decoded;
    try {
      decoded = jwt.verify(accessToken, JWT_SECRET);
    } catch (err) {
      return res.status(400).json({ message: 'Invalid or expired password reset link.' });
    }

    if (decoded.type !== 'password_reset' || !decoded.id) {
      return res.status(400).json({ message: 'Invalid reset token.' });
    }

    const consumeResult = await consumeResetToken(decoded.id, accessToken);
    if (!consumeResult.ok) {
      return res.status(400).json({ message: 'Invalid or expired password reset link.' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(String(newPassword), salt);

    const { error: updateError } = await supabase
      .from('users')
      .update({ password_hash: hashedPassword })
      .eq('id', decoded.id);

    if (updateError) throw updateError;

    return res.status(200).json({ message: 'Password updated successfully!' });
  } catch (error) {
    logger.error('Reset password error', error);
    return next(error);
  }
});

module.exports = router;
