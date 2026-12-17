const { User } = require('../models');

const TEACHING_ROLES = ['instructor', 'admin'];

async function findTeachingCapableUser(studioId, userId) {
  if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) return null;
  const parsedId = Number(userId);

  const user = await User.findOne({
    where: { id: parsedId, studioId, role: TEACHING_ROLES },
    attributes: ['id', 'username', 'role'],
  });
  return user;
}

// Resolves who actually taught the class for an attendance write.
// Explicit instructorId (any authorized attendance user may select any eligible
// teaching-capable user in the studio) wins; otherwise defaults to the logged-in
// user when teaching-capable; otherwise explicit selection is required.
// Returns { ok: true, instructorId } or { ok: false, status, error }.
async function resolveAttendanceInstructor({ req, studioId, requestedInstructorId }) {
  if (requestedInstructorId !== undefined && requestedInstructorId !== null) {
    const parsed = Number(requestedInstructorId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, status: 400, error: 'instructorId must be a positive integer' };
    }
    const instructor = await findTeachingCapableUser(studioId, parsed);
    if (!instructor) {
      return { ok: false, status: 404, error: 'Instructor not found' };
    }
    return { ok: true, instructorId: parsed };
  }

  const selfId = req && req.user && req.user.id ? Number(req.user.id) : null;
  if (selfId) {
    const self = await findTeachingCapableUser(studioId, selfId);
    if (self) return { ok: true, instructorId: selfId };
  }
  return {
    ok: false,
    status: 400,
    error: 'instructorId is required: select the instructor who taught the class',
  };
}

module.exports = {
  TEACHING_ROLES,
  findTeachingCapableUser,
  resolveAttendanceInstructor,
};
