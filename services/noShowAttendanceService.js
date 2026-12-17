const { Op, Transaction } = require('sequelize');
const { sequelize, Attendance, Member, MemberType, Salon } = require('../models');
const { getAuthenticatedStudioId } = require('../middleware/tenantContext');
const { getStudioLocalDate } = require('./instructorFeeHistoryService');
const packageNotificationService = require('./packageNotificationService');

function error(status, message) {
  return Object.assign(new Error(message), { status });
}

async function createNoShow(req, memberId) {
  const studioId = getAuthenticatedStudioId(req);
  const { salonId, date, instructorId, reservationId } = req.body;
  if (!memberId || !salonId || !date) throw error(400, 'Missing required fields');
  if (instructorId != null || reservationId != null) {
    throw error(400, 'A no-show cannot have an instructor or reservation');
  }
  if (req.user.role === 'instructor') {
    const assigned = Array.isArray(req.user.assignedSalonIds) ? req.user.assignedSalonIds.map(Number) : [];
    if (!assigned.includes(Number(salonId))) throw error(403, 'Forbidden: not assigned to salon');
  }
  if (!(await Salon.findOne({ where: { id: salonId, studioId }, attributes: ['id'] }))) {
    throw error(404, 'Salon not found');
  }

  if (typeof date !== 'string') throw error(400, 'Invalid attendance date');
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(date);
  if (!dateOnly && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(date)) {
    throw error(400, 'Invalid attendance date');
  }
  const calendarPart = date.slice(0, 10);
  const calendarDate = new Date(`${calendarPart}T12:00:00Z`);
  if (Number.isNaN(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== calendarPart) {
    throw error(400, 'Invalid attendance date');
  }
  let at = new Date(dateOnly ? `${date}T12:00:00Z` : date);
  if (Number.isNaN(at.getTime())) {
    throw error(400, 'Invalid attendance date');
  }
  let localDate = await getStudioLocalDate(studioId, at);
  if (dateOnly && localDate !== date) {
    at = new Date(at.getTime() + (localDate < date ? 12 : -12) * 3600000);
    localDate = await getStudioLocalDate(studioId, at);
  }
  if (!localDate || (dateOnly && localDate !== date)) throw error(400, 'Invalid attendance date');

  let attendance;
  try {
    attendance = await sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
      const member = await Member.findOne({
        where: { id: memberId, studioId, isActive: true, deletedAt: null },
        transaction,
      });
      if (!member) throw error(404, 'Member not found');
      const memberType = await MemberType.findOne({ where: { id: member.memberTypeId, studioId }, transaction });
      if (!memberType) throw error(400, 'Member type not found');
      if (memberType.isCardBased) throw error(400, 'No-shows require a package membership');

      const row = await Attendance.create({
        studioId, memberId: member.id, salonId, date: at,
        kind: 'no_show', noShowLocalDate: localDate, reservationId: null, instructorId: null,
      }, { transaction });
      const [updated] = await Member.update(
        { remainingLessons: sequelize.literal('"remainingLessons" - 1') },
        { where: { id: member.id, studioId, remainingLessons: { [Op.gt]: 0 } }, transaction }
      );
      if (updated !== 1) throw error(400, 'No remaining lessons');
      return row;
    });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') throw error(409, 'No-show already recorded for this member and date');
    throw err;
  }

  try {
    await packageNotificationService.checkRemainingLessonsThreshold(memberId, { studioId });
  } catch (notifyErr) {
    console.error('[Notification] threshold check failed:', notifyErr && notifyErr.message);
  }
  return attendance;
}

async function createDeductedAttendance(values) {
  return sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
    const [updated] = await Member.update(
      { remainingLessons: sequelize.literal('"remainingLessons" - 1') },
      { where: { id: values.memberId, studioId: values.studioId, remainingLessons: { [Op.gt]: 0 } }, transaction }
    );
    if (updated !== 1) throw error(400, 'No remaining lessons');
    return Attendance.create(values, { transaction });
  });
}

module.exports = { createNoShow, createDeductedAttendance };
