const jwt = require('jsonwebtoken');

/**
 * JWT Bearer auth middleware.
 * Verifies Authorization: Bearer <token> using process.env.JWT_SECRET.
 * On success sets req.user = { id, username }.
 */
function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || req.headers.Authorization;
    if (!header || typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return res.status(500).json({ message: 'Server authentication is not configured.' });
    }

    const decoded = jwt.verify(token, secret);

    // Reject non-auth tokens (e.g. password reset tokens) for normal API access.
    if (decoded.type && decoded.type !== 'auth') {
      return res.status(401).json({ message: 'Invalid authentication token.' });
    }

    if (!decoded.id) {
      return res.status(401).json({ message: 'Invalid authentication token.' });
    }

    req.user = {
      id: decoded.id,
      username: decoded.username || null,
      email: decoded.email || null,
    };

    return next();
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired token.' });
  }
}

module.exports = { requireAuth };
