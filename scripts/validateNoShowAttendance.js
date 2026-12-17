const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'no-show-validation-'));
process.env.DB_PATH = path.join(tmpRoot, 'validation.sqlite');

const {
  sequelize, Studio, User, Salon, Equipment, MemberType, Member, LessonPackage,
  MemberLessonPackage, Reservation, Attendance, NotificationJob,
} = require('../models');
const ensureAttendanceKindColumns = require('../ensureAttendanceKindColumns');
const attendanceController = require('../controllers/attendanceController');
const memberController = require('../controllers/memberController');
const reportsController = require('../controllers/reportsController');
const memberSelfService = require('../services/memberSelfService');
const packageNotifications = require('../services/packageNotificationService');
const notificationWorker = require('../services/notificationWorker');
const { getStudioLocalDate } = require('../services/instructorFeeHistoryService');

function response() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
  };
}

async function call(handler, user, body = {}, params = {}, query = {}) {
  const res = response();
  await handler({ user, body, params, query }, res);
  return res;
}

async function run() {
  await sequelize.query('CREATE TABLE Attendances (id INTEGER PRIMARY KEY, studioId INTEGER NOT NULL, memberId INTEGER NOT NULL)');
  await sequelize.query('INSERT INTO Attendances (id, studioId, memberId) VALUES (1, 1, 1)');
  await ensureAttendanceKindColumns();
  await ensureAttendanceKindColumns();
  const [legacy] = await sequelize.query('SELECT kind, noShowLocalDate FROM Attendances WHERE id = 1');
  assert.deepStrictEqual(legacy[0], { kind: 'completed', noShowLocalDate: '' });
  await sequelize.query("INSERT INTO Attendances (id, studioId, memberId, kind, noShowLocalDate) VALUES (2, 1, 1, 'no_show', '2026-01-01')");
  await assert.rejects(sequelize.query("INSERT INTO Attendances (id, studioId, memberId, kind, noShowLocalDate) VALUES (3, 1, 1, 'no_show', '2026-01-01')"), { name: 'SequelizeUniqueConstraintError' });
  await sequelize.sync({ force: true });

  const studio = await Studio.create({ name: 'A', studioCode: 'test-a', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const otherStudio = await Studio.create({ name: 'B', studioCode: 'test-b', country: 'TR', currency: 'TRY', timezone: 'Pacific/Kiritimati' });
  const owner = await User.create({ username: 'owner', password: 'hash', role: 'admin', studioId: studio.id, groupSessionFee: 50 });
  await studio.update({ ownerUserId: owner.id });
  const admin = { id: owner.id, role: 'admin', studioId: studio.id, assignedSalonIds: [], permissions: [] };
  const otherOwner = await User.create({ username: 'other-owner', password: 'hash', role: 'admin', studioId: otherStudio.id });
  const otherAdmin = { id: otherOwner.id, role: 'admin', studioId: otherStudio.id, assignedSalonIds: [], permissions: [] };
  const salon = await Salon.create({ name: 'Salon', type: 'Yoga', studioId: studio.id });
  const otherSalon = await Salon.create({ name: 'Other', type: 'Yoga', studioId: otherStudio.id });
  const equipment = await Equipment.create({ name: 'Mat', type: 'Mat', salonId: salon.id, studioId: studio.id });
  const type = await MemberType.create({ name: 'Package', color: '#AABBCC', studioId: studio.id });
  const cardType = await MemberType.create({ name: 'Card', color: '#AABBCC', isCardBased: true, studioId: studio.id });
  const otherType = await MemberType.create({ name: 'Other package', color: '#AABBCC', studioId: otherStudio.id });
  const pkg = await LessonPackage.create({ name: 'Package', lessonCount: 5, price: 100, studioId: studio.id });
  let phone = 1000000000;
  async function makeMember(balance = 3, memberTypeId = type.id) {
    return Member.create({ name: 'Test Member', phone: `+90${phone++}`, memberTypeId, assignedSalonIds: [salon.id], remainingLessons: balance, studioId: studio.id });
  }
  async function balance(member) {
    return Number((await Member.findByPk(member.id)).remainingLessons);
  }
  const today = await getStudioLocalDate(studio.id);
  const now = new Date();
  const previous = new Date(now.getTime() - 14 * 86400000);
  const previousDate = await getStudioLocalDate(studio.id, previous);

  const member = await makeMember();
  const base = { memberId: member.id, salonId: salon.id, date: today, kind: 'no_show' };
  let res = await call(attendanceController.addAttendance, admin, base);
  assert.strictEqual(res.statusCode, 201, JSON.stringify(res.body));
  const noShow = res.body;
  assert.strictEqual(noShow.kind, 'no_show');
  assert.strictEqual(noShow.reservationId, null);
  assert.strictEqual(noShow.instructorId, null);
  assert.strictEqual(await balance(member), 2);
  assert.strictEqual(await Reservation.count(), 0);
  const lowJob = await NotificationJob.findOne({ where: { studioId: studio.id, type: 'package_low_lessons' } });
  assert.ok(lowJob, 'package threshold notification still generated');
  assert.strictEqual(await NotificationJob.count({ where: { studioId: studio.id, type: 'class_reminder' } }), 0);

  res = await call(memberController.addAttendance, admin, { salonId: salon.id, date: today, kind: 'no_show' }, { id: member.id });
  assert.strictEqual(res.statusCode, 409);
  res = await call(attendanceController.addAttendance, admin, { ...base, date: `${today}T09:00:00Z` });
  assert.strictEqual(res.statusCode, 409, 'timestamp and date-only use the same studio-local date');
  assert.strictEqual(await balance(member), 2);
  res = await call(attendanceController.updateAttendance, admin, { salonId: salon.id, kind: 'completed' }, { id: noShow.id });
  assert.strictEqual(res.statusCode, 400);
  res = await call(attendanceController.addAttendance, admin, { ...base, date: 'invalid' });
  assert.strictEqual(res.statusCode, 400);
  res = await call(attendanceController.addAttendance, admin, { ...base, date: '2026-02-30' });
  assert.strictEqual(res.statusCode, 400);
  res = await call(attendanceController.addAttendance, admin, { ...base, instructorId: owner.id });
  assert.strictEqual(res.statusCode, 400);
  res = await call(attendanceController.addAttendance, otherAdmin, { ...base, salonId: otherSalon.id });
  assert.strictEqual(res.statusCode, 404);
  res = await call(attendanceController.deleteAttendance, otherAdmin, {}, { id: noShow.id });
  assert.strictEqual(res.statusCode, 404);
  const otherMember = await Member.create({ name: 'Other member', phone: '+901000000999', memberTypeId: otherType.id, assignedSalonIds: [otherSalon.id], remainingLessons: 2, studioId: otherStudio.id });
  res = await call(memberController.addAttendance, otherAdmin, { salonId: otherSalon.id, date: today, kind: 'no_show' }, { id: otherMember.id });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.body.noShowLocalDate, today);
  assert.strictEqual(await balance(otherMember), 1);
  res = await call(memberController.addAttendance, otherAdmin, { salonId: otherSalon.id, date: '2026-03-01T11:00:00Z', kind: 'no_show' }, { id: otherMember.id });
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.body.noShowLocalDate, '2026-03-02');
  res = await call(memberController.addAttendance, otherAdmin, { salonId: otherSalon.id, date: '2026-03-02', kind: 'no_show' }, { id: otherMember.id });
  assert.strictEqual(res.statusCode, 409);
  const instructor = { id: owner.id, role: 'instructor', studioId: studio.id, assignedSalonIds: [], permissions: ['attendances'] };
  res = await call(memberController.addAttendance, instructor, { salonId: salon.id, date: today, kind: 'no_show' }, { id: member.id });
  assert.strictEqual(res.statusCode, 403);
  const cardMember = await makeMember(5, cardType.id);
  res = await call(memberController.addAttendance, admin, { salonId: salon.id, date: today, kind: 'no_show' }, { id: cardMember.id });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(await balance(cardMember), 5);
  const emptyMember = await makeMember(0);
  res = await call(attendanceController.addAttendance, admin, { ...base, memberId: emptyMember.id });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(await Attendance.count({ where: { memberId: emptyMember.id } }), 0);

  const rollbackMember = await makeMember(3);
  const originalUpdate = Member.update;
  try {
    Member.update = async () => { throw new Error('injected deduction failure'); };
    const failed = await call(attendanceController.addAttendance, admin, { ...base, memberId: rollbackMember.id });
    assert.strictEqual(failed.statusCode, 400);
    assert.strictEqual(await Attendance.count({ where: { memberId: rollbackMember.id } }), 0);
    assert.strictEqual(await balance(rollbackMember), 3);
  } finally {
    Member.update = originalUpdate;
  }
  const originalCreate = MemberLessonPackage.create;
  try {
    MemberLessonPackage.create = async () => { throw new Error('injected assignment failure'); };
    const failed = await call(memberController.addLessonPackage, admin, { lessonPackageId: pkg.id }, { id: rollbackMember.id });
    assert.strictEqual(failed.statusCode, 400);
    const fresh = await Member.findByPk(rollbackMember.id);
    assert.strictEqual(Number(fresh.remainingLessons), 3);
    assert.strictEqual(Number(fresh.totalDebt), 0);
  } finally {
    MemberLessonPackage.create = originalCreate;
  }

  const staffHistory = await call(attendanceController.getAttendance, admin);
  assert.strictEqual(staffHistory.body.find((row) => row.id === noShow.id).kind, 'no_show');
  const history = await memberSelfService.getAttendances({ memberId: member.id, memberStudioId: studio.id });
  assert.strictEqual(history[0].kind, 'no_show');
  assert.strictEqual(history[0].instructor, null);
  assert.strictEqual((await memberSelfService.getAttendances({ memberId: member.id, memberStudioId: otherStudio.id })).length, 0);

  const reservation = await Reservation.create({ memberId: member.id, equipmentId: equipment.id, salonId: salon.id, date: previousDate, time: '10:00', studioId: studio.id });
  const completed = await Attendance.create({ memberId: member.id, salonId: salon.id, date: previous, reservationId: reservation.id, instructorId: owner.id, studioId: studio.id });
  assert.strictEqual(completed.kind, 'completed');
  await packageNotifications.checkMemberInactivity({ studioId: studio.id, now });
  const jobs = await NotificationJob.findAll({ where: { studioId: studio.id, type: 'member_inactive' } });
  const inactiveJob = jobs.find((job) => job.payload.notifications.some((n) => n.payload.memberId === member.id));
  assert.ok(inactiveJob, 'no-show does not reset inactivity scheduling');
  const delivered = await notificationWorker.memberInactiveJobHandler(inactiveJob);
  assert.ok(delivered.created > 0, 'no-show does not suppress inactivity at delivery');
  await noShow.update({ reservationId: reservation.id, instructorId: owner.id });
  const tomorrow = await getStudioLocalDate(studio.id, new Date(now.getTime() + 86400000));
  const report = await call(reportsController.getReports, admin, {}, {}, { startDate: previousDate, endDate: tomorrow });
  assert.strictEqual(report.statusCode, 200);
  assert.strictEqual(report.body.summary.totalAttendanceCount, 1);
  assert.strictEqual(report.body.summary.estimatedInstructorCost, 50);
  assert.strictEqual(report.body.instructorAttendanceBreakdown[0].attendanceCount, 1);
  assert.strictEqual(report.body.instructorSessionBreakdown[0].participantCount, 1);
  await noShow.update({ reservationId: null, instructorId: null });

  await member.update({ memberTypeId: cardType.id });
  const originalIncrement = Member.increment;
  try {
    Member.increment = async () => { throw new Error('injected refund failure'); };
    const failed = await call(attendanceController.deleteAttendance, admin, {}, { id: noShow.id });
    assert.strictEqual(failed.statusCode, 400);
    assert.ok(await Attendance.findByPk(noShow.id));
    assert.strictEqual(await balance(member), 2);
  } finally {
    Member.increment = originalIncrement;
  }
  const deleted = await Promise.all([
    call(attendanceController.deleteAttendance, admin, {}, { id: noShow.id }),
    call(attendanceController.deleteAttendance, admin, {}, { id: noShow.id }),
  ]);
  assert.deepStrictEqual(deleted.map((r) => r.statusCode).sort(), [204, 404]);
  assert.strictEqual(await balance(member), 3, 'one refund even after member type change and simultaneous deletes');

  const raceMember = await makeMember(2);
  const raceBody = { memberId: raceMember.id, salonId: salon.id, date: today, kind: 'no_show' };
  const duplicates = await Promise.all([
    call(attendanceController.addAttendance, admin, raceBody),
    call(memberController.addAttendance, admin, raceBody, { id: raceMember.id }),
  ]);
  assert.deepStrictEqual(duplicates.map((r) => r.statusCode).sort(), [201, 409]);
  assert.strictEqual(await balance(raceMember), 1);
  assert.strictEqual(await Attendance.count({ where: { memberId: raceMember.id, kind: 'no_show' } }), 1);

  const lastLessonMember = await makeMember(1);
  await Reservation.create({ memberId: lastLessonMember.id, equipmentId: equipment.id, salonId: salon.id, date: today, time: '10:00', studioId: studio.id });
  const lastLesson = await Promise.all([
    call(attendanceController.addAttendance, admin, { memberId: lastLessonMember.id, salonId: salon.id, date: today, kind: 'no_show' }),
    call(memberController.addAttendance, admin, { salonId: salon.id, date: today, instructorId: owner.id }, { id: lastLessonMember.id }),
  ]);
  assert.deepStrictEqual(lastLesson.map((r) => r.statusCode).sort(), [201, 400]);
  assert.strictEqual(await balance(lastLessonMember), 0);
  assert.strictEqual(await Attendance.count({ where: { memberId: lastLessonMember.id } }), 1);

  const packageMember = await makeMember(3);
  const packageBody = { memberId: packageMember.id, salonId: salon.id, date: today, kind: 'no_show' };
  const mixed = await Promise.all([
    call(attendanceController.addAttendance, admin, packageBody),
    call(memberController.addLessonPackage, admin, { lessonPackageId: pkg.id }, { id: packageMember.id }),
  ]);
  assert.deepStrictEqual(mixed.map((r) => r.statusCode), [201, 200]);
  assert.strictEqual(await balance(packageMember), 7, 'simultaneous package assignment and no-show both apply');
  const assignment = await MemberLessonPackage.findOne({ where: { memberId: packageMember.id } });
  const nextDate = await getStudioLocalDate(studio.id, new Date(now.getTime() - 86400000));
  const mixedDelete = await Promise.all([
    call(attendanceController.addAttendance, admin, { ...packageBody, date: nextDate }),
    call(memberController.deleteAssignedLessonPackage, admin, {}, { memberId: packageMember.id, assignedPackageId: assignment.id }),
  ]);
  assert.deepStrictEqual(mixedDelete.map((r) => r.statusCode), [201, 204]);
  assert.strictEqual(await balance(packageMember), 1, 'simultaneous package deletion and no-show both apply');

  const retiringMember = await makeMember(1);
  const deactivationRace = await Promise.all([
    call(attendanceController.addAttendance, admin, { ...base, memberId: retiringMember.id }),
    call(memberController.deleteMember, admin, { confirmResetLessons: true }, { id: retiringMember.id }),
  ]);
  assert.ok([201, 404].includes(deactivationRace[0].statusCode));
  assert.strictEqual(deactivationRace[1].statusCode, 200);
  assert.strictEqual(await balance(retiringMember), 0);
  assert.strictEqual(await Attendance.count({ where: { memberId: retiringMember.id, kind: 'no_show' } }), deactivationRace[0].statusCode === 201 ? 1 : 0);
  console.log('No-show attendance validation passed.');
}

run().then(async () => {
  await sequelize.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}).catch(async (err) => {
  console.error(err);
  await sequelize.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.exitCode = 1;
});
