// Delete assigned lesson package from member
exports.deleteAssignedLessonPackage = async (req, res) => {
  const { memberId, assignedPackageId } = req.params;
  const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId }) });
  if (!member) return res.sendStatus(404);

  const assignment = await MemberLessonPackage.findOne({
    where: withStudioWhere(req, { id: assignedPackageId, memberId: member.id }),
  });
  if (!assignment) return res.sendStatus(404);
  try {
    await sequelize.transaction({ type: 'IMMEDIATE' }, async (transaction) => {
      const currentMember = await Member.findOne({ where: withStudioWhere(req, { id: member.id }), transaction });
      if (!currentMember) throw Object.assign(new Error('Member not found'), { status: 404 });
      const currentAssignment = await MemberLessonPackage.findOne({
        where: withStudioWhere(req, { id: assignment.id, memberId: currentMember.id }),
        include: [{ model: LessonPackage, attributes: ['lessonCount', 'price'] }],
        transaction,
      });
      if (!currentAssignment) throw Object.assign(new Error('Assigned package already deleted'), { status: 409 });
      // Pricing belongs to the assignment; lesson count comes from the catalog.
      const lessonCount = currentAssignment.LessonPackage ? currentAssignment.LessonPackage.lessonCount : null;
      const price = currentAssignment.finalPrice != null
        ? Number(currentAssignment.finalPrice)
        : (currentAssignment.originalPrice != null ? Number(currentAssignment.originalPrice) : null);
      const count = lessonCount != null ? Number(lessonCount) : null;
      if (count != null && !Number.isFinite(count)) throw Object.assign(new Error('Invalid lesson count'), { status: 400 });
      const deleted = await MemberLessonPackage.destroy({
        where: withStudioWhere(req, { id: currentAssignment.id, memberId: currentMember.id }), transaction,
      });
      if (deleted !== 1) throw Object.assign(new Error('Assigned package already deleted'), { status: 409 });
      if (count != null) {
        const [updated] = await Member.update(
          { remainingLessons: sequelize.literal(`MAX(0, COALESCE("remainingLessons", 0) - ${count})`) },
          { where: withStudioWhere(req, { id: currentMember.id }), transaction }
        );
        if (updated !== 1) throw new Error('Member not found');
      }
      if (price != null) {
        await applyMemberDebtDelta(req, currentMember.id, -price, transaction);
      }
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
  res.sendStatus(204);
};
// Edit assigned lesson package pricing (originalPrice/discountType/discountValue).
// finalPrice is computed server-side with the same discount rules as
// addLessonPackage. Package identity, lesson count, dates and remainingLessons
// are immutable. In ONE transaction: persist the new pricing and shift
// member.totalDebt by (newFinalPrice - oldFinalPrice) — no clamp, so member
// credit (negative balance) is preserved. Payment/refund records are untouched.
exports.updateAssignedLessonPackage = async (req, res) => {
  const { sequelize } = require('../models');
  try {
    const { memberId, assignedPackageId } = req.params;
    const { originalPrice, discountType, discountValue } = req.body || {};

    // Reject immutable/unknown fields explicitly.
    const allowed = new Set(['originalPrice', 'discountType', 'discountValue']);
    for (const key of Object.keys(req.body || {})) {
      if (!allowed.has(key)) {
        return res.status(400).json({ error: `Field '${key}' cannot be edited on an assigned package` });
      }
    }

    const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId }) });
    if (!member) return res.sendStatus(404);
    const assignment = await MemberLessonPackage.findOne({
      where: withStudioWhere(req, { id: assignedPackageId, memberId: member.id }),
    });
    if (!assignment) return res.sendStatus(404);

    // New values default to current ones.
    const newOriginalPrice = originalPrice !== undefined ? Number(originalPrice) : Number(assignment.originalPrice);
    if (isNaN(newOriginalPrice) || newOriginalPrice < 0) {
      return res.status(400).json({ error: 'originalPrice must be a non-negative number' });
    }
    const newDiscountType = discountType !== undefined ? discountType : assignment.discountType;
    const newDiscountValue = discountValue !== undefined ? discountValue : assignment.discountValue;

    // Same discount rules as addLessonPackage.
    let finalPrice = newOriginalPrice;
    let safeDiscountType = null;
    let safeDiscountValue = null;
    if (newDiscountType === 'amount' || newDiscountType === 'percent') {
      safeDiscountType = newDiscountType;
      safeDiscountValue = Number(newDiscountValue) || 0;
      if (newDiscountType === 'amount') {
        if (safeDiscountValue < 0 || safeDiscountValue > newOriginalPrice) {
          return res.status(400).json({ error: 'Invalid discount amount' });
        }
        finalPrice = newOriginalPrice - safeDiscountValue;
      } else {
        if (safeDiscountValue < 0 || safeDiscountValue > 100) {
          return res.status(400).json({ error: 'Invalid discount percent' });
        }
        finalPrice = newOriginalPrice * (1 - safeDiscountValue / 100);
      }
      if (finalPrice < 0) finalPrice = 0;
    } else if (newDiscountType !== null && newDiscountType !== undefined) {
      return res.status(400).json({ error: 'discountType must be null, amount or percent' });
    }

    // Pre-image from the PRE-TRANSACTION read. The optimistic lock below compares
    // against this snapshot: if a concurrent edit changed the persisted pricing
    // after our read, the conditional UPDATE matches 0 rows -> 409, and the
    // balance is never touched.
    const preImage = {
      originalPrice: assignment.originalPrice,
      discountType: assignment.discountType,
      discountValue: assignment.discountValue,
      finalPrice: assignment.finalPrice,
    };
    let oldFinalPrice;
    let memberTotalDebt;
    await sequelize.transaction({ type: 'IMMEDIATE' }, async (t) => {
      const currentMember = await Member.findOne({ where: withStudioWhere(req, { id: member.id }), transaction: t });
      if (!currentMember) throw Object.assign(new Error('Member not found'), { status: 404 });
      const currentAssignment = await MemberLessonPackage.findOne({
        where: withStudioWhere(req, { id: assignment.id, memberId: currentMember.id }),
        transaction: t,
      });
      if (!currentAssignment) throw Object.assign(new Error('Assigned package was modified concurrently; retry'), { status: 409 });
      // Optimistic concurrency: the UPDATE only applies when the persisted
      // pricing still matches the pre-transaction snapshot.
      const lockWhere = {
        id: assignment.id,
        memberId: currentMember.id,
        studioId: currentAssignment.studioId,
        originalPrice: preImage.originalPrice,
        discountType: preImage.discountType,
        discountValue: preImage.discountValue,
        finalPrice: preImage.finalPrice,
      };

      const [matched] = await MemberLessonPackage.update(
        {
          originalPrice: newOriginalPrice,
          discountType: safeDiscountType,
          discountValue: safeDiscountValue,
          finalPrice,
        },
        { where: lockWhere, transaction: t }
      );
      if (matched !== 1) throw { status: 409, message: 'Assigned package was modified concurrently; retry' };
      oldFinalPrice = Number(currentAssignment.finalPrice != null ? currentAssignment.finalPrice : currentAssignment.originalPrice);
      await applyMemberDebtDelta(req, currentMember.id, finalPrice - oldFinalPrice, t);
      await currentMember.reload({ transaction: t });
      memberTotalDebt = currentMember.totalDebt;
    });

    res.json({
      memberId: member.id,
      assignedPackageId: assignment.id,
      originalPrice: newOriginalPrice,
      discountType: safeDiscountType,
      discountValue: safeDiscountValue,
      finalPrice,
      oldFinalPrice,
      memberTotalDebt,
    });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Failed to update assigned package' });
  }
};
// Restore/reactivate member (admin only)
exports.restoreMember = async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only admin can reactivate members' });
    }
    const memberId = req.params.id;
    const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId }) });
    if (!member) {
      return res.status(404).json({ message: 'Member not found' });
    }
    member.isActive = true;
    member.deletedAt = null;
    await member.save();
    return res.json({ message: 'Member reactivated successfully', memberId });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to reactivate member', error: err.message });
  }
};
const { sequelize, Member, MemberAccount, MemberAccountMembership, MemberMeasurement, MemberType, Salon, LessonPackage, Attendance, Reservation, MemberLessonPackage, User } = require('../models');
const { Op } = require('sequelize');
const { withStudioWhere, getAuthenticatedStudioId } = require('../middleware/tenantContext');
const {
  resolveAttendanceInstructor,
  findTeachingCapableUser,
} = require('../services/attendanceInstructorService');
const { linkSafeCrossStudioMembers } = require('../services/memberActivationService');
const packageNotificationService = require('../services/packageNotificationService');
const { createNoShow, createDeductedAttendance } = require('../services/noShowAttendanceService');
const { createSignedPayment, applyMemberDebtDelta } = require('../services/paymentBalanceService');
const { CLASSIFICATIONS, normalizePhone } = require('../utils/phoneNormalization');

function getEligibleNormalizedPhone(phone) {
  const result = normalizePhone(phone);
  if (
    result.classification === CLASSIFICATIONS.TURKISH_MOBILE
    || result.classification === CLASSIFICATIONS.INTERNATIONAL_E164
  ) {
    return result.normalizedPhone;
  }
  return null;
}

const measurementFields = ['height', 'weight', 'waist', 'hip', 'chest', 'arm', 'leg', 'shoulder', 'bodyFatPercentage'];

function pickMeasurementFields(source) {
  return Object.fromEntries(measurementFields.map((field) => [field, source?.[field]]));
}

function normalizeNullableDecimalField(value) {
  if (value === undefined) {
    return { provided: false };
  }
  if (value === null) {
    return { provided: true, value: null };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') {
      return { provided: true, value: null };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return { provided: true, error: 'Measurement fields must be numeric, null, or empty' };
    }
    return { provided: true, value: parsed };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { provided: true, error: 'Measurement fields must be numeric, null, or empty' };
    }
    return { provided: true, value };
  }
  return { provided: true, error: 'Measurement fields must be numeric, null, or empty' };
}

function normalizeMeasuredAtInput(value) {
  if (value === undefined || value === null || value === '') {
    return { value: new Date() };
  }

  const parsedDate = new Date(value);
  if (Number.isNaN(parsedDate.getTime())) {
    return { error: 'measuredAt must be a valid date' };
  }

  return { value: parsedDate };
}

async function validateMemberRelations(req, { memberTypeId, assignedSalonIds, assignedInstructorId }) {
  const normalized = {};

  if (memberTypeId !== undefined) {
    const parsedMemberTypeId = Number(memberTypeId);
    if (!Number.isInteger(parsedMemberTypeId) || parsedMemberTypeId <= 0) {
      throw { status: 400, message: 'memberTypeId must be an integer' };
    }
    const memberType = await MemberType.findOne({ where: withStudioWhere(req, { id: parsedMemberTypeId }) });
    if (!memberType) {
      throw { status: 404, message: 'Not found' };
    }
    normalized.memberTypeId = parsedMemberTypeId;
  }

  if (assignedSalonIds !== undefined) {
    if (!Array.isArray(assignedSalonIds)) {
      throw { status: 400, message: 'assignedSalonIds must be an array' };
    }

    const parsedSalonIds = assignedSalonIds.map((value) => Number(value));
    if (parsedSalonIds.some((value) => !Number.isInteger(value) || value <= 0)) {
      throw { status: 404, message: 'Not found' };
    }

    const uniqueSalonIds = [...new Set(parsedSalonIds)];
    if (uniqueSalonIds.length > 0) {
      const salonCount = await Salon.count({
        where: withStudioWhere(req, {
          id: { [Op.in]: uniqueSalonIds },
        }),
      });
      if (salonCount !== uniqueSalonIds.length) {
        throw { status: 404, message: 'Not found' };
      }
    }

    normalized.assignedSalonIds = parsedSalonIds;
  }

  if (assignedInstructorId !== undefined) {
    if (assignedInstructorId === null) {
      normalized.assignedInstructorId = null;
    } else {
      const parsedInstructorId = Number(assignedInstructorId);
      if (!Number.isInteger(parsedInstructorId) || parsedInstructorId <= 0) {
        throw { status: 400, message: 'assignedInstructorId must be an integer or null' };
      }
      const instructor = await findTeachingCapableUser(getAuthenticatedStudioId(req), parsedInstructorId);
      if (!instructor) {
        throw { status: 404, message: 'Not found' };
      }
      normalized.assignedInstructorId = parsedInstructorId;
    }
  }

  return normalized;
}

async function emailExistsInStudio(req, email, excludeMemberId) {
  if (email === null || email === undefined) return false;

  const where = withStudioWhere(req, { email });
  if (excludeMemberId !== undefined && excludeMemberId !== null) {
    where.id = { [Op.ne]: Number(excludeMemberId) };
  }

  const existing = await Member.findOne({ where, attributes: ['id'] });
  return Boolean(existing);
}

exports.createMember = async (req, res) => {
  try {
    const { name, phone, email, memberTypeId, assignedSalonIds, assignedInstructorId } = req.body;
    if (!name || !phone || !memberTypeId || !assignedSalonIds) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (typeof name !== 'string' || typeof phone !== 'string') {
      return res.status(400).json({ error: 'Invalid field types' });
    }
    // Email is optional, but if present, must be string
    if (email !== undefined && email !== null && typeof email !== 'string') {
      return res.status(400).json({ error: 'Invalid field types' });
    }
    // Normalize phone: remove spaces, dashes, parentheses
    let normalizedPhone = phone.replace(/[\s\-()]/g, '');
    // Keep +90 if present
    if (!/^\+90[0-9]{10}$/.test(normalizedPhone)) {
      return res.status(400).json({ error: 'Phone must start with +90 and have 12 digits' });
    }
    if (!Array.isArray(assignedSalonIds)) return res.status(400).json({ error: 'assignedSalonIds must be an array' });
    // Prevent duplicate active members by name or phone (tenant-scoped)
    const duplicate = await Member.findOne({
      where: withStudioWhere(req, {
        isActive: true,
        [Op.or]: [
          { name },
          { phone: normalizedPhone }
        ]
      })
    });
    if (duplicate) {
      return res.status(400).json({ error: 'Aynı isim veya telefon numarasıyla kayıtlı bir üye zaten var.' });
    }
    const relationValidation = await validateMemberRelations(req, {
      memberTypeId,
      assignedSalonIds,
      assignedInstructorId,
    });

    // Email: allow null, trim if present, else null
    const safeEmail = typeof email === 'string' && email.trim() !== '' ? email.trim() : null;
    if (safeEmail !== null && await emailExistsInStudio(req, safeEmail)) {
      return res.status(400).json({ error: 'Bu email zaten kayıtlı' });
    }
    const memberPayload = {
      name,
      phone: normalizedPhone,
      normalizedPhone: getEligibleNormalizedPhone(normalizedPhone),
      email: safeEmail,
      memberTypeId: relationValidation.memberTypeId,
      assignedSalonIds: relationValidation.assignedSalonIds,
      assignedInstructorId: relationValidation.assignedInstructorId,
      studioId: getAuthenticatedStudioId(req),
    };
    for (const field of measurementFields) {
      const normalized = normalizeNullableDecimalField(req.body[field]);
      if (normalized.error) {
        return res.status(400).json({ error: normalized.error });
      }
      if (normalized.provided) {
        memberPayload[field] = normalized.value;
      }
    }
    let member;
    await sequelize.transaction(async (transaction) => {
      member = await Member.create(memberPayload, { transaction });
      if (member.normalizedPhone) {
        const account = await MemberAccount.findOne({
          where: { normalizedPhone: member.normalizedPhone, status: 'active' },
          transaction,
        });
        if (account) {
          await linkSafeCrossStudioMembers(account.id, member.normalizedPhone, transaction);
        }
      }
    });
    res.status(201).json(member);
  } catch (error) {
    if (error && Number.isInteger(error.status)) {
      return res.status(error.status).json({ error: error.message || 'Not found' });
    }
    if (error.name === 'SequelizeUniqueConstraintError') {
      const field = error.errors?.[0]?.path;
      if (field === 'phone') {
        return res.status(400).json({ error: 'Bu telefon numarası zaten kayıtlı' });
      } else if (field === 'email') {
        return res.status(400).json({ error: 'Bu email zaten kayıtlı' });
      }
    }
    console.error('createMember error name:', error.name);
    console.error('createMember errors:', error.errors?.map(e => ({
      message: e.message,
      path: e.path,
      value: e.value,
      validatorKey: e.validatorKey
    })));
    res.status(400).json({ error: error.message, details: error.errors?.map(e => ({
      message: e.message,
      path: e.path,
      value: e.value,
      validatorKey: e.validatorKey
    })) });
  }
};

// Maps memberIds to their global account status for studio views.
// 'active' = linked active account, 'disabled' = linked disabled account,
// 'pending' = no linked account. Distinct from Member.isActive (studio membership).
async function getAccountStatusByMemberId(studioId, memberIds) {
  const ids = [...new Set((memberIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const result = new Map(ids.map((id) => [id, 'pending']));
  if (ids.length === 0) return result;

  const memberships = await MemberAccountMembership.findAll({
    where: { studioId, memberId: { [Op.in]: ids } },
    attributes: ['memberId', 'accountId'],
  });
  if (memberships.length === 0) return result;

  const accountIds = [...new Set(memberships.map((m) => Number(m.accountId)))];
  const accounts = await MemberAccount.findAll({
    where: { id: { [Op.in]: accountIds } },
    attributes: ['id', 'status'],
  });
  const statusByAccountId = new Map(accounts.map((a) => [Number(a.id), a.status]));

  for (const membership of memberships) {
    const status = statusByAccountId.get(Number(membership.accountId));
    result.set(Number(membership.memberId), status === 'active' ? 'active' : 'disabled');
  }
  return result;
}

exports.getMembers = async (req, res) => {
  try {
    console.log('[DEBUG] Entering getMembers endpoint');
    console.log('[DEBUG] req.query:', req.query);
    const onlyMyMembers = req.query.onlyMyMembers === 'true';
    let where = { isActive: true };
    let filterMode = 'all';
    if (req.user.role === 'instructor' && onlyMyMembers) {
      where.assignedInstructorId = req.user.id;
      filterMode = 'onlyMyMembers';
    }
    console.log('[DEBUG] final member filter mode:', filterMode);
    console.log('[DEBUG] before DB query, where:', where);
    const members = await Member.findAll({ where: withStudioWhere(req, where) });
    console.log('[DEBUG] after DB query, count:', members.length);
    const accountStatusByMemberId = await getAccountStatusByMemberId(
      getAuthenticatedStudioId(req),
      members.map((m) => m.id)
    );
    console.log('[DEBUG] before response.json');
    res.json(members.map((m) => {
      const obj = m.toJSON();
      obj.accountStatus = accountStatusByMemberId.get(Number(m.id)) || 'pending';
      return obj;
    }));
  } catch (err) {
    console.error('[DEBUG] getMembers error:', err && err.message, err && err.stack);
    res.status(500).json({ error: 'Failed to fetch members', details: err && err.message });
  }
};

// GET /members/all (admin only)
exports.getAllMembers = async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  const members = await Member.findAll({ where: withStudioWhere(req, {}) });
  res.json(members);
};

exports.getMember = async (req, res) => {
  const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
  if (!member) return res.sendStatus(404);
  // Get assigned lesson packages
  const assignments = await MemberLessonPackage.findAll({
    where: withStudioWhere(req, { memberId: member.id }),
    include: [{
      model: LessonPackage,
      attributes: ['id', 'name', 'lessonCount', 'price']
    }],
    order: [['assignedAt', 'DESC']]
  });
  const assignedLessonPackages = assignments.map(a => ({
    id: a.id,
    lessonPackageId: a.lessonPackageId,
    name: a.LessonPackage?.name,
    lessonCount: a.LessonPackage?.lessonCount,
    // Assigned net price (what the member was charged), not the catalog price.
    price: a.finalPrice != null ? a.finalPrice : (a.originalPrice != null ? a.originalPrice : a.LessonPackage?.price),
    assignedAt: a.assignedAt,
    originalPrice: a.originalPrice,
    discountType: a.discountType,
    discountValue: a.discountValue,
    finalPrice: a.finalPrice
  }));
  const memberObj = member.toJSON();
  memberObj.assignedLessonPackages = assignedLessonPackages;
  const accountStatusByMemberId = await getAccountStatusByMemberId(
    getAuthenticatedStudioId(req),
    [member.id]
  );
  memberObj.accountStatus = accountStatusByMemberId.get(Number(member.id)) || 'pending';
  // Always include assignedInstructorId in detail
  res.json(memberObj);
};

exports.getMemberMeasurements = async (req, res) => {
  try {
    const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!member) return res.sendStatus(404);

    const measurements = await MemberMeasurement.findAll({
      where: withStudioWhere(req, { memberId: member.id }),
      order: [['measuredAt', 'DESC'], ['id', 'DESC']],
    });

    return res.json(measurements);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
};

exports.addMemberMeasurement = async (req, res) => {
  try {
    const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!member) return res.sendStatus(404);

    const normalizedMeasuredAt = normalizeMeasuredAtInput(req.body.measuredAt);
    if (normalizedMeasuredAt.error) {
      return res.status(400).json({ error: normalizedMeasuredAt.error });
    }

    if (
      req.body.notes !== undefined &&
      req.body.notes !== null &&
      typeof req.body.notes !== 'string'
    ) {
      return res.status(400).json({ error: 'notes must be a string' });
    }

    const snapshotMeasurements = pickMeasurementFields(member.toJSON());
    for (const field of measurementFields) {
      const normalized = normalizeNullableDecimalField(req.body[field]);
      if (normalized.error) {
        return res.status(400).json({ error: normalized.error });
      }
      if (normalized.provided) {
        snapshotMeasurements[field] = normalized.value;
      }
    }

    const notes = typeof req.body.notes === 'string' && req.body.notes.trim() !== ''
      ? req.body.notes.trim()
      : null;
    const createdByUserId = req.user?.id ? Number(req.user.id) : null;

    let createdMeasurement;
    await sequelize.transaction(async (t) => {
      createdMeasurement = await MemberMeasurement.create({
        memberId: member.id,
        measuredAt: normalizedMeasuredAt.value,
        ...snapshotMeasurements,
        notes,
        createdByUserId,
        studioId: getAuthenticatedStudioId(req),
      }, { transaction: t });

      member.set(snapshotMeasurements);
      await member.save({ transaction: t });
    });

    return res.status(201).json(createdMeasurement);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
};

exports.updateMember = async (req, res) => {
  try {
    const { name, phone, email, memberTypeId, assignedSalonIds, assignedInstructorId } = req.body;
    const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!member) return res.sendStatus(404);
    if (phone && !/^\+90[0-9]{10}$/.test(phone)) return res.status(400).json({ error: 'Phone must start with +90 and have 12 digits' });
    if (name && typeof name !== 'string') return res.status(400).json({ error: 'Invalid name type' });
    if (phone && typeof phone !== 'string') return res.status(400).json({ error: 'Invalid phone type' });
    if (email !== undefined && email !== null && typeof email !== 'string') return res.status(400).json({ error: 'Invalid email type' });
    if (assignedSalonIds && !Array.isArray(assignedSalonIds)) return res.status(400).json({ error: 'assignedSalonIds must be an array' });

    const relationValidation = await validateMemberRelations(req, {
      memberTypeId,
      assignedSalonIds,
      assignedInstructorId,
    });

    if (name) member.name = name;
    if (phone) {
      // Studio contact phone may change freely. This never touches the linked
      // MemberAccount.normalizedPhone (global login identity) and never unlinks
      // or relinks the existing membership. linkSafeCrossStudioMembers only runs
      // on create/login/activation (not on member update), so editing the contact
      // phone cannot auto-connect this member to another account.
      member.phone = phone;
      member.normalizedPhone = getEligibleNormalizedPhone(member.phone);
    }
    // Email: allow null, trim if present, else null
    if (email !== undefined) {
      const safeEmail = typeof email === 'string' && email.trim() !== '' ? email.trim() : null;
      if (safeEmail !== null && await emailExistsInStudio(req, safeEmail, member.id)) {
        return res.status(400).json({ error: 'Bu email zaten kayıtlı' });
      }
      member.email = safeEmail;
    }
    if (memberTypeId) member.memberTypeId = relationValidation.memberTypeId;
    if (assignedSalonIds) member.assignedSalonIds = relationValidation.assignedSalonIds;
    if (assignedInstructorId !== undefined) member.assignedInstructorId = relationValidation.assignedInstructorId;
    const measurementUpdates = {};
    for (const field of measurementFields) {
      const normalized = normalizeNullableDecimalField(req.body[field]);
      if (normalized.error) {
        return res.status(400).json({ error: normalized.error });
      }
      if (normalized.provided) {
        measurementUpdates[field] = normalized.value;
      }
    }
    member.set(measurementUpdates);
    await member.save();
    const savedMember = await Member.findOne({ where: withStudioWhere(req, { id: member.id }) });
    if (!savedMember) return res.sendStatus(404);
    res.json(savedMember);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
};

exports.deleteMember = async (req, res) => {
  const { sequelize } = require('../models');
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only admin can deactivate members' });
    }
    const memberId = req.params.id;
    const confirmResetLessons = req.body?.confirmResetLessons === true || req.query?.confirmResetLessons === 'true';
    await sequelize.transaction({ type: 'IMMEDIATE' }, async (t) => {
      const member = await Member.findOne({ where: withStudioWhere(req, { id: memberId }), transaction: t });
      if (!member) throw Object.assign(new Error('Member not found'), { status: 404 });
      if (Number(member.totalDebt) > 0) {
        throw Object.assign(new Error('Borcu olan üye pasifleştirilemez. Lütfen önce borcu kapatın.'), { status: 400 });
      }
      if (Number(member.totalDebt) < 0) {
        throw Object.assign(new Error('Kredi bakiyesi olan üye pasifleştirilemez. Lütfen önce krediyi iade edin.'), { status: 400 });
      }
      if (Number(member.remainingLessons) > 0 && !confirmResetLessons) {
        throw Object.assign(new Error('Üyenin kalan dersi var. Pasifleştirilirse kalan dersler sıfırlanacak.'), { status: 409 });
      }
      // If confirmed, zero out remaining lessons
      if (Number(member.remainingLessons) > 0) {
        member.remainingLessons = 0;
      }
      // Soft delete: set isActive=false, deletedAt=now
      member.isActive = false;
      member.deletedAt = new Date();
      await member.save({ transaction: t });
      // Delete all reservations for this member (single and recurring)
      await Reservation.destroy({
        where: withStudioWhere(req, { memberId }),
        transaction: t
      });
      // Do NOT delete attendance or payments
    });
    return res.json({ message: 'Member deactivated successfully', memberId });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    return res.status(500).json({ message: 'Failed to deactivate member', error: err.message });
  }
};

// Add lesson package to member
exports.addLessonPackage = async (req, res) => {
  try {
    const { lessonPackageId, discountType, discountValue } = req.body;
    const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!member) return res.sendStatus(404);
    const lessonPackage = await LessonPackage.findOne({ where: withStudioWhere(req, { id: lessonPackageId }) });
    if (!lessonPackage) return res.sendStatus(404);

    // Discount logic
    const originalPrice = Number(lessonPackage.price);
    let finalPrice = originalPrice;
    let safeDiscountType = null;
    let safeDiscountValue = null;
    if (discountType === 'amount' || discountType === 'percent') {
      safeDiscountType = discountType;
      safeDiscountValue = Number(discountValue) || 0;
      if (discountType === 'amount') {
        if (safeDiscountValue < 0 || safeDiscountValue > originalPrice) {
          return res.status(400).json({ error: 'Invalid discount amount' });
        }
        finalPrice = originalPrice - safeDiscountValue;
      } else if (discountType === 'percent') {
        if (safeDiscountValue < 0 || safeDiscountValue > 100) {
          return res.status(400).json({ error: 'Invalid discount percent' });
        }
        finalPrice = originalPrice * (1 - safeDiscountValue / 100);
      }
      if (finalPrice < 0) finalPrice = 0;
    }

    const assignment = await sequelize.transaction({ type: 'IMMEDIATE' }, async (transaction) => {
      await member.reload({ transaction });
      if (Number(member.totalDebt) + finalPrice < 0) {
        throw new Error('totalDebt cannot be negative');
      }
      const [updated] = await Member.update(
        { totalDebt: sequelize.literal(`COALESCE("totalDebt", 0) + ${sequelize.escape(finalPrice)}`) },
        { where: withStudioWhere(req, { id: member.id }), transaction }
      );
      if (updated !== 1) throw new Error('Member not found');
      await Member.increment('remainingLessons', { by: Number(lessonPackage.lessonCount), where: withStudioWhere(req, { id: member.id }), transaction });
      await member.reload({ transaction });
      return MemberLessonPackage.create({
        memberId: member.id,
        lessonPackageId: lessonPackage.id,
        assignedAt: new Date(),
        originalPrice,
        discountType: safeDiscountType,
        discountValue: safeDiscountValue,
        finalPrice,
        studioId: getAuthenticatedStudioId(req),
      }, { transaction });
    });
    // Notification: new package assigned (non-blocking).
    try {
      await packageNotificationService.notifyPackageAssigned(assignment, { studioId: getAuthenticatedStudioId(req) });
    } catch (notifyErr) {
      console.error('[Notification] package assigned notify failed:', notifyErr && notifyErr.message);
    }
    // Return assignment info (including pricing fields)
    res.json({
      memberId: member.id,
      lessonPackageId: lessonPackage.id,
      assignedAt: assignment.assignedAt,
      originalPrice,
      discountType: safeDiscountType,
      discountValue: safeDiscountValue,
      finalPrice,
      memberTotalDebt: member.totalDebt,
      memberRemainingLessons: member.remainingLessons
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// Track payment (positive amount) or refund (negative amount). Same signed
// balance rule as paymentController: balance = net charges − signed payments.
// Overpayment creates member credit (negative balance). A refund may not exceed
// the member's available credit.
exports.addPayment = async (req, res) => {
  try {
    const { amount, paymentMethodId, date } = req.body;
    if (amount === undefined || amount === null || !paymentMethodId || !date) return res.status(400).json({ error: 'Missing required fields' });
    if (isNaN(amount) || Number(amount) === 0) return res.status(400).json({ error: 'Amount must be a non-zero number (negative for refunds)' });
    const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!member) return res.sendStatus(404);
    const signedAmount = Number(amount);
    const payment = await createSignedPayment(req, member.id, signedAmount, paymentMethodId, date);
    res.status(201).json(payment);
  } catch (err) {
    if (err.status === 404) return res.sendStatus(404);
    res.status(err.status || 400).json({ error: err.message });
  }
};

// Track attendance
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

exports.addAttendance = async (req, res) => {
  try {
    const { salonId, date } = req.body;
    const studioId = getAuthenticatedStudioId(req);
    if (req.body.kind === 'no_show') {
      const attendance = await createNoShow(req, req.params.id);
      return res.status(201).json(attendance);
    }
    if (req.body.kind !== undefined && req.body.kind !== 'completed') {
      return res.status(400).json({ error: 'Invalid attendance kind' });
    }
    if (!salonId || !date) return res.status(400).json({ error: 'Missing required fields' });
    if (req.user && req.user.role === 'instructor') {
      const assigned = Array.isArray(req.user.assignedSalonIds) ? req.user.assignedSalonIds.map(Number) : [];
      if (!assigned.includes(Number(salonId))) {
        return res.status(403).json({ error: 'Forbidden: not assigned to salon' });
      }
    }
    const member = await Member.findOne({ where: withStudioWhere(req, { id: req.params.id }) });
    if (!member) return res.sendStatus(404);

    const reservationMatch = await findReservationMatch(member.id, date, { studioId, salonId: Number(salonId) });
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

    const attendance = await createDeductedAttendance({
      memberId: member.id,
      salonId,
      date: attendanceDateTime,
      reservationId: reservationMatch.reservationId,
      instructorId,
      studioId,
    });
    // Notification: remaining-lessons threshold (2/0) after successful attendance.
    try {
      await packageNotificationService.checkRemainingLessonsThreshold(member.id, { studioId });
    } catch (notifyErr) {
      console.error('[Notification] threshold check failed:', notifyErr && notifyErr.message);
    }
    res.status(201).json(attendance);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
};
