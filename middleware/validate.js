/**
 * Small hand-rolled validation helpers.
 * Keep dependencies light; return 400 JSON with messages on failure.
 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  // Simple, pragmatic email check (not RFC-perfect, but avoids obvious bad input).
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function isUuidLike(value) {
  if (typeof value !== 'string') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim());
}

function badRequest(res, message, details) {
  const payload = { message };
  if (details && details.length) payload.errors = details;
  return res.status(400).json(payload);
}

function validateBody(schema) {
  return (req, res, next) => {
    const body = isPlainObject(req.body) ? req.body : {};
    const errors = [];

    for (const [field, rules] of Object.entries(schema)) {
      const value = body[field];
      const label = rules.label || field;

      if (rules.required && (value === undefined || value === null || (typeof value === 'string' && value.trim() === ''))) {
        errors.push(`${label} is required.`);
        continue;
      }

      if (value === undefined || value === null || value === '') continue;

      if (rules.type === 'string' && typeof value !== 'string') {
        errors.push(`${label} must be a string.`);
        continue;
      }
      if (rules.type === 'array' && !Array.isArray(value)) {
        errors.push(`${label} must be an array.`);
        continue;
      }

      if (rules.email && !isValidEmail(value)) {
        errors.push(`${label} must be a valid email address.`);
      }
      if (rules.minLength && typeof value === 'string' && value.trim().length < rules.minLength) {
        errors.push(`${label} must be at least ${rules.minLength} characters long.`);
      }
      if (rules.maxLength && typeof value === 'string' && value.trim().length > rules.maxLength) {
        errors.push(`${label} must be at most ${rules.maxLength} characters long.`);
      }
      if (rules.uuid && !isUuidLike(value)) {
        errors.push(`${label} must be a valid id.`);
      }
      if (rules.nonEmpty && typeof value === 'string' && value.trim().length === 0) {
        errors.push(`${label} cannot be empty.`);
      }
      if (rules.custom) {
        const msg = rules.custom(value, body, req);
        if (msg) errors.push(msg);
      }
    }

    if (errors.length > 0) {
      return badRequest(res, 'Validation failed.', errors);
    }
    return next();
  };
}

// Prebuilt validators for common routes.
const validateRegister = validateBody({
  username: { required: true, type: 'string', minLength: 3, maxLength: 30, label: 'Username' },
  email: { required: true, type: 'string', email: true, maxLength: 254, label: 'Email' },
  password: { required: true, type: 'string', minLength: 6, maxLength: 128, label: 'Password' },
});

const validateLogin = validateBody({
  email: { required: true, type: 'string', email: true, maxLength: 254, label: 'Email' },
  password: { required: true, type: 'string', minLength: 1, maxLength: 128, label: 'Password' },
});

const validateForgotPassword = validateBody({
  email: { required: true, type: 'string', email: true, maxLength: 254, label: 'Email' },
  clientUrl: { required: false, type: 'string', maxLength: 500, label: 'Client URL' },
});

const validateResetPassword = validateBody({
  accessToken: { required: true, type: 'string', minLength: 10, label: 'Access token' },
  newPassword: { required: true, type: 'string', minLength: 6, maxLength: 128, label: 'New password' },
});

const validateChannelCreate = validateBody({
  name: { required: true, type: 'string', minLength: 1, maxLength: 50, label: 'Channel name' },
  description: { required: false, type: 'string', maxLength: 200, label: 'Description' },
});

const validateGroupCreate = validateBody({
  name: { required: true, type: 'string', minLength: 1, maxLength: 80, label: 'Group name' },
  description: { required: false, type: 'string', maxLength: 200, label: 'Description' },
  memberIds: {
    required: false,
    type: 'array',
    label: 'Member IDs',
    custom: (value) => {
      if (!value.every(isUuidLike)) return 'Member IDs must contain valid user ids.';
      if (value.length > 100) return 'Member IDs list is too large.';
      return null;
    },
  },
});

const validateFriendAdd = validateBody({
  userId: { required: true, type: 'string', uuid: true, label: 'User ID' },
  friendId: { required: true, type: 'string', uuid: true, label: 'Friend ID' },
});

const validateMessageSend = validateBody({
  content: { required: true, type: 'string', minLength: 1, maxLength: 5000, label: 'Message content' },
});

const validateMessageEdit = validateBody({
  content: { required: true, type: 'string', minLength: 1, maxLength: 5000, label: 'Message content' },
});

function validatePagination(req, res, next) {
  const { limit, before } = req.query;
  const errors = [];
  if (limit !== undefined) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) errors.push('limit must be an integer between 1 and 100.');
  }
  if (before !== undefined) {
    const d = new Date(before);
    if (Number.isNaN(d.getTime())) errors.push('before must be a valid ISO date.');
  }
  if (errors.length) return badRequest(res, 'Validation failed.', errors);
  return next();
}

function validateSearchQuery(req, res, next) {
  const q = req.query.q;
  if (!isNonEmptyString(q)) return badRequest(res, 'Validation failed.', ['q is required.']);
  if (String(q).trim().length > 200) return badRequest(res, 'Validation failed.', ['q is too long.']);
  return next();
}

function requireUuidParam(paramName, label = 'ID') {
  return (req, res, next) => {
    const value = req.params[paramName];
    if (!isUuidLike(value)) return badRequest(res, 'Validation failed.', [`${label} must be a valid id.`]);
    return next();
  };
}

module.exports = {
  isUuidLike,
  isNonEmptyString,
  validateBody,
  validateRegister,
  validateLogin,
  validateForgotPassword,
  validateResetPassword,
  validateChannelCreate,
  validateGroupCreate,
  validateFriendAdd,
  validateMessageSend,
  validateMessageEdit,
  validatePagination,
  validateSearchQuery,
  requireUuidParam,
};
