const { Transaction } = require('sequelize');
const { sequelize, Attendance, Member, MemberType, Reservation, Salon, User } = require('../models');
const { withStudioWhere, getAuthenticatedStudioId } = require('../middleware/tenantContext');
const {
  resolveAttendanceInstructor,
} = require('../services/attendanceInstructorService');
const packageNotificationService = require('../services/packageNotificationService');
const { createNoShow, createDeductedAttendance } = require('../services/noShowAttendanceService');

function getAssignedSalonIds(req) {
  const ids = req && req.user && Array.isArray(req.user.assignedSalonIds) ? req.user.assignedSalonIds : [];
  return ids.map((id) => Number(id));
}

function instructorSalonForbidden(req, salonIds) {
  if (!req.user || req.user.role !== 'instructor') return false;
  const assigned = getAssignedSalonIds(req);
  return salonIds.some((salonId) => !assigned.includes(Number(salonId)));
}

const LOCAL_TIMEZONE = 'Europe/Istanbul';

function toLocalDateString(value) {
  const parsedDate = new Date(value);
  if (Number.isNaN(parsedDate.getTime())) return null;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: LOCAL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(parsedDate);

  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;

  if (!year || !month || !day) return null;
  return `${year}-${month}-${day}`;
}

function combineDateAndTime(dateOnly, reservationTime) {
  if (!dateOnly || !reservationTime) return null;

  const trimmedTime = String(reservationTime).trim();
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(trimmedTime)) return null;

  const normalizedTime = trimmedTime.length === 5 ? `${trimmedTime}:00` : trimmedTime;
  return `${dateOnly} ${normalizedTime}`;
}

async function findReservationMatch(memberId, attendanceDate, options = {}) {
  const { studioId, salonId } = options;
  const localDate = toLocalDateString(attendanceDate);
  if (!localDate) {
    return { kind: 'invalid-date' };
  }

  const reservations = await Reservation.findAll({
    where: {
      memberId,
      date: localDate,
      studioId,
      ...(salonId !== undefined ? { salonId } : {}),
    },
    attributes: ['id', 'date', 'time'],
    limit: 2,
    order: [['id', 'ASC']],
  });

  if (reservations.length === 0) return { kind: 'none' };
  if (reservations.length > 1) return { kind: 'multiple' };

  return {
    kind: 'single',
    reservationId: reservations[0].id,
    reservationDate: reservations[0].date,
    reservationTime: reservations[0].time,
    localDate,
  };
}

exports.getAttendance = async (req, res) => {
  try {
    let where = {};
    if (req.query.assignedSalonIds) {
      // Only for instructors: restrict to assigned salons
      console.log('[DEBUG] Filtering attendances for assignedSalonIds:', req.query.assignedSalonIds);
      where.salonId = req.query.assignedSalonIds;
    }
    const attendanceList = await Attendance.findAll({
      where: withStudioWhere(req, where),
      include: [{
        model: User,
        as: 'Instructor',
        attributes: ['id', 'username'],
        required: false,
      }],
      order: [['date', 'DESC']],
    });
    res.json(attendanceList);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.addAttendance = async (req, res) => {
  try {
    const { memberId, salonId, date } = req.body;
    const studioId = getAuthenticatedStudioId(req);

    if (req.body.kind === 'no_show') {
      const attendance = await createNoShow(req, memberId);
      return res.status(201).json(attendance);
    }
    if (req.body.kind !== undefined && req.body.kind !== 'completed') {
      return res.status(400).json({ error: 'Invalid attendance kind' });
    }
    if (!memberId || !salonId || !date) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const salon = await Salon.findOne({ where: withStudioWhere(req, { id: salonId }) });
    if (!salon) return res.sendStatus(404);

    const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId, isActive: true }) });
    if (!member) {
      return res.sendStatus(404);
    }

    const reservationMatch = await findReservationMatch(memberId, date, { studioId, salonId: Number(salonId) });
    if (reservationMatch.kind === 'invalid-date') {
      return res.status(400).json({ error: 'Invalid attendance date' });
    }
    if (reservationMatch.kind === 'none') {
      return res.status(400).json({ error: 'Bu üyenin seçilen tarihte rezervasyonu bulunamadı' });
    }
    if (reservationMatch.kind === 'multiple') {
      return res.status(409).json({ error: 'Bu üyenin seçilen tarihte birden fazla rezervasyonu var' });
    }

    const attendanceDateTime = combineDateAndTime(
      reservationMatch.localDate || reservationMatch.reservationDate,
      reservationMatch.reservationTime,
    );
    if (!attendanceDateTime) {
      return res.status(400).json({ error: 'Invalid reservation time' });
    }

    // instructorId = the instructor who actually taught the class (not the recorder).
    const instructorResolution = await resolveAttendanceInstructor({
      req,
      studioId,
      requestedInstructorId: req.body.instructorId,
    });
    if (!instructorResolution.ok) {
      return res.status(instructorResolution.status).json({ error: instructorResolution.error });
    }
    const instructorId = instructorResolution.instructorId;

    // Load MemberType for card-based logic
    const memberType = await MemberType.findOne({ where: withStudioWhere(req, { id: member.memberTypeId }) });
    if (!memberType) {
      return res.status(400).json({ error: 'Member type not found' });
    }

    if (memberType.isCardBased) {
      // Card-based: allow attendance, do not check or decrement remainingLessons
      const attendance = await Attendance.create({
        memberId,
        salonId,
        date: attendanceDateTime,
        reservationId: reservationMatch.reservationId,
        instructorId,
        studioId,
      });
      return res.status(201).json(attendance);
    } else {
      // Normal: require remainingLessons > 0, decrement as before
      const attendance = await createDeductedAttendance({
        memberId,
        salonId,
        date: attendanceDateTime,
        reservationId: reservationMatch.reservationId,
        instructorId,
        studioId,
      });
      // Notification: remaining-lessons threshold (2/0) after successful attendance.
      try {
        await packageNotificationService.checkRemainingLessonsThreshold(memberId, { studioId });
      } catch (notifyErr) {
        console.error('[Notification] threshold check failed:', notifyErr && notifyErr.message);
      }
      return res.status(201).json(attendance);
    }
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
};

exports.updateAttendance = async (req, res) => {
  try {
    const studioId = getAuthenticatedStudioId(req);
    const attendance = await Attendance.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!attendance) {
      return res.sendStatus(404);
    }
    const { date, salonId, memberId, instructorId } = req.body;

    if (attendance.kind === 'no_show') {
      if (instructorSalonForbidden(req, [attendance.salonId])) {
        return res.status(403).json({ error: 'Forbidden: not assigned to salon' });
      }
      return res.status(400).json({ error: 'No-show records cannot be edited; delete and recreate instead' });
    }
    if (!salonId) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    if (instructorSalonForbidden(req, [attendance.salonId, salonId])) {
      return res.status(403).json({ error: 'Forbidden: not assigned to salon' });
    }
    if (req.body.kind !== undefined && req.body.kind !== attendance.kind) {
      return res.status(400).json({ error: 'Attendance kind cannot be changed' });
    }

    const salon = await Salon.findOne({ where: withStudioWhere(req, { id: salonId }) });
    if (!salon) {
      return res.sendStatus(404);
    }

    const nextMemberId = memberId !== undefined ? Number(memberId) : attendance.memberId;
    if (Number.isNaN(nextMemberId)) {
      return res.status(400).json({ error: 'Invalid memberId' });
    }

    const nextDate = date !== undefined ? date : attendance.date;
    const nextSalonId = Number(salonId);
    const currentLocalDate = toLocalDateString(attendance.date);
    const nextLocalDate = toLocalDateString(nextDate);
    if (!nextLocalDate) {
      return res.status(400).json({ error: 'Invalid attendance date' });
    }

    const memberChanged = nextMemberId !== attendance.memberId;
    if (memberChanged) {
      const member = await Member.findOne({ where: withStudioWhere(req, { id: nextMemberId, isActive: true }) });
      if (!member) {
        return res.sendStatus(404);
      }
    }

    const dateChanged = currentLocalDate !== nextLocalDate;
    const salonChanged = nextSalonId !== Number(attendance.salonId);
    let nextAttendanceDate = attendance.date;
    if (memberChanged || dateChanged || salonChanged) {
      const reservationMatch = await findReservationMatch(nextMemberId, nextDate, { studioId, salonId: nextSalonId });
      if (reservationMatch.kind === 'none') {
        return res.status(400).json({ error: 'Bu üyenin seçilen tarihte rezervasyonu bulunamadı' });
      }
      if (reservationMatch.kind === 'multiple') {
        return res.status(409).json({ error: 'Bu üyenin seçilen tarihte birden fazla rezervasyonu var' });
      }
      if (reservationMatch.kind === 'invalid-date') {
        return res.status(400).json({ error: 'Invalid attendance date' });
      }

      nextAttendanceDate = combineDateAndTime(
        reservationMatch.localDate || reservationMatch.reservationDate,
        reservationMatch.reservationTime,
      );
      if (!nextAttendanceDate) {
        return res.status(400).json({ error: 'Invalid reservation time' });
      }

      attendance.reservationId = reservationMatch.reservationId;
    }

    // instructorId = the instructor who actually taught the class (not the recorder).
    let nextInstructorId = attendance.instructorId;
    if (instructorId !== undefined) {
      if (instructorId === null) {
        return res.status(400).json({ error: 'instructorId cannot be null' });
      }
      const instructorResolution = await resolveAttendanceInstructor({
        req,
        studioId,
        requestedInstructorId: instructorId,
      });
      if (!instructorResolution.ok) {
        return res.status(instructorResolution.status).json({ error: instructorResolution.error });
      }
      nextInstructorId = instructorResolution.instructorId;
    }

    attendance.memberId = nextMemberId;
    attendance.date = nextAttendanceDate;
  attendance.salonId = salonId;
    attendance.instructorId = nextInstructorId;
    await attendance.save();

    res.json(attendance);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.deleteAttendance = async (req, res) => {
  try {
    await sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, async (transaction) => {
      const attendance = await Attendance.findOne({ where: withStudioWhere(req, { id: req.params.id }), transaction });
      if (!attendance) throw Object.assign(new Error('Attendance not found'), { status: 404 });
      if (instructorSalonForbidden(req, [attendance.salonId])) {
        throw Object.assign(new Error('Forbidden: not assigned to salon'), { status: 403 });
      }
      const member = await Member.findOne({ where: withStudioWhere(req, { id: attendance.memberId }), transaction });
      if (!member && attendance.kind === 'no_show') {
        throw Object.assign(new Error('Cannot restore lesson: member not found'), { status: 409 });
      }
      if (member) {
        const memberType = await MemberType.findOne({ where: withStudioWhere(req, { id: member.memberTypeId }), transaction });
        if (attendance.kind === 'no_show' || !memberType || !memberType.isCardBased) {
          await Member.increment('remainingLessons', { by: 1, where: withStudioWhere(req, { id: member.id }), transaction });
        }
      }
      await attendance.destroy({ transaction });
    });
    return res.sendStatus(204);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
};
