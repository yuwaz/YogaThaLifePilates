const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'supersecret';

function normalizeAuthArray(value) {
  if (Array.isArray(value)) {
    return value;
  }

  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return [];
    }
  }

  return [];
}

function normalizeStudioId(value) {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  if (Number.isSafeInteger(parsed) && parsed > 0) {
    return parsed;
  }
  throw new Error('A valid studioId is required to issue a staff token');
}

function buildAuthPayload(userLike) {
  if (!userLike || !Number.isSafeInteger(userLike.id) || userLike.id <= 0
    || !['admin', 'instructor'].includes(userLike.role)) {
    throw new Error('A valid staff identity is required to issue a token');
  }
  const assignedSalonIds = normalizeAuthArray(userLike && userLike.assignedSalonIds);
  const permissions = normalizeAuthArray(userLike && userLike.permissions);
  const studioId = normalizeStudioId(userLike && userLike.studioId);

  return {
    id: userLike.id,
    role: userLike.role,
    assignedSalonIds,
    permissions,
    studioId,
  };
}

function signAuthToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '30d' });
}

module.exports = {
  buildAuthPayload,
  signAuthToken,
};
