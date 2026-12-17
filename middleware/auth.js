const jwt = require('jsonwebtoken');
const { User, Studio } = require('../models');
const { buildAuthPayload } = require('../utils/authToken');
const { getStudioOwnerUserId, isStudioOwner } = require('../services/studioOwnerService');
const JWT_SECRET = process.env.JWT_SECRET || 'supersecret';

// Authenticate JWT token
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.sendStatus(401);
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.sendStatus(403);
  }
  if (!decoded || !Number.isSafeInteger(decoded.id) || decoded.id <= 0
    || !Number.isSafeInteger(decoded.studioId) || decoded.studioId <= 0) {
    return res.sendStatus(403);
  }
  try {
    const user = await User.findOne({
      where: { id: decoded.id, studioId: decoded.studioId },
      attributes: ['id', 'studioId', 'role', 'permissions', 'assignedSalonIds'],
      include: [{ model: Studio, attributes: [], required: true }],
    });
    if (!user || !['admin', 'instructor'].includes(user.role)) return res.sendStatus(401);
    req.user = buildAuthPayload(user);
    req.authContext = {
      hasExplicitStudioContext: true,
      studioIdSource: 'token',
    };
    return next();
  } catch (err) {
    console.error('Staff authentication database error:', err);
    return res.status(503).json({ error: 'AUTHENTICATION_UNAVAILABLE' });
  }
}

async function requireStudioOwner(req, res, next) {
  try {
    const ownerUserId = await getStudioOwnerUserId(req.user.studioId);
    if (!isStudioOwner(req.user, ownerUserId)) {
      return res.status(403).json({ error: 'STUDIO_OWNER_REQUIRED' });
    }
    return next();
  } catch (err) {
    console.error('Studio owner verification error:', err);
    return res.status(503).json({ error: 'AUTHORIZATION_UNAVAILABLE' });
  }
}

// Role-based access
function authorizeRoles(roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) return res.sendStatus(403);
    next();
  };
}

// Instructor can only access assigned salons
function authorizeInstructorSalon(salonIdField = 'salonId') {
  return (req, res, next) => {
    if (req.user.role === 'admin') return next();
    const salonId = req.body[salonIdField] || req.params[salonIdField];
    if (!req.user.assignedSalonIds.includes(Number(salonId))) return res.sendStatus(403);
    next();
  };
}


// Page-level permission middleware
// Usage: authorizePagePermission('payments'), authorizePagePermission('members'), etc.
function authorizePagePermission(pageKey) {
  return (req, res, next) => {
    const { role, permissions } = req.user;
    // Admin always allowed
    if (role === 'admin') return next();
    // Defensive: ensure permissions is array
    let perms = permissions;
    if (!Array.isArray(perms)) {
      if (typeof perms === 'string') {
        try { perms = JSON.parse(perms); } catch { perms = [perms]; }
      } else if (!perms) {
        perms = [];
      } else {
        perms = Array.from(perms);
      }
    }
    // Allow if user has pageKey (e.g. 'payments')
    if (perms.includes(pageKey)) return next();
    // Allow if user has any permission starting with pageKey + ':'
    if (perms.some(p => typeof p === 'string' && p.startsWith(pageKey + ':'))) return next();
    // Forbidden
    return res.status(403).json({ error: 'Forbidden: missing permission', perms, required: pageKey });
  };
}

// Action-level permission middleware with fallback to page-level
// Usage: authorizeActionPermission('payments:create'), etc.
function authorizeActionPermission(required) {
  return (req, res, next) => {
    const { role, permissions } = req.user;
    if (role === 'admin') return next();
    let perms = permissions;
    if (!Array.isArray(perms)) {
      if (typeof perms === 'string') {
        try { perms = JSON.parse(perms); } catch { perms = [perms]; }
      } else if (!perms) {
        perms = [];
      } else {
        perms = Array.from(perms);
      }
    }
    const baseKey = required.split(':')[0];
    // Global: allow if user has required action or base page permission
    if (perms.includes(required) || perms.includes(baseKey)) return next();
    return res.status(403).json({ error: 'Forbidden: missing permission', perms, required });
  };
}

module.exports = { authenticateToken, requireStudioOwner, authorizeRoles, authorizeInstructorSalon, authorizePagePermission, authorizeActionPermission };
