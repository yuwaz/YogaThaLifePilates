const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-teacher-notifications-'));
const dbPath = path.join(tmpRoot, 'validation.sqlite');
process.env.DB_PATH = dbPath;

const {
  sequelize, Studio, User, Salon, Equipment, MemberType, Member, Reservation,
  Attendance, Notification, NotificationJob, DeviceToken, LessonPackage, MemberLessonPackage,
} = require('../models');
const notifications = require('../services/notificationService');
const reservationNotifications = require('../services/reservationNotificationService');
const packageNotifications = require('../services/packageNotificationService');
const worker = require('../services/notificationWorker');
const push = require('../services/pushDeliveryService');
const inbox = require('../controllers/notificationController');

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
  };
}

function staffReq(user, extra = {}) {
  return { user: { id: user.id, studioId: user.studioId, role: user.role }, query: {}, params: {}, ...extra };
}

async function run() {
  await sequelize.sync({ force: true });
  const studio = await Studio.create({ name: 'A', studioCode: 'a-studio', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const otherStudio = await Studio.create({ name: 'B', studioCode: 'b-studio', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const owner = await User.create({ username: 'owner', password: 'hash', role: 'admin', studioId: studio.id });
  await studio.update({ ownerUserId: owner.id });
  const admin = await User.create({ username: 'teacher-admin', password: 'hash', role: 'admin', studioId: studio.id });
  const instructor = await User.create({ username: 'instructor', password: 'hash', role: 'instructor', studioId: studio.id });
  const outsider = await User.create({ username: 'other', password: 'hash', role: 'admin', studioId: otherStudio.id });
  const salon = await Salon.create({ name: 'Room', type: 'Yoga', studioId: studio.id });
  const equipment = await Equipment.create({ name: 'Mat', type: 'Mat', studioId: studio.id, salonId: salon.id });
  const memberType = await MemberType.create({ name: 'Group', color: '#AABBCC', studioId: studio.id });
  const member = await Member.create({
    name: 'Member', phone: '+905550000001', studioId: studio.id, memberTypeId: memberType.id,
    assignedSalonIds: [salon.id], assignedInstructorId: admin.id, remainingLessons: 2, isActive: true,
  });
  const crossMember = await Member.create({
    name: 'Cross', phone: '+905550000002', studioId: studio.id, memberTypeId: memberType.id,
    assignedSalonIds: [salon.id], assignedInstructorId: outsider.id, remainingLessons: 10, isActive: true,
  });
  assert.strictEqual(await notifications.resolveInstructorRecipientForMember(studio.id, member.id), admin.id);
  assert.strictEqual(await notifications.resolveInstructorRecipientForMember(studio.id, crossMember.id), null);
  await member.update({ assignedInstructorId: owner.id });
  assert.strictEqual(await notifications.resolveInstructorRecipientForMember(studio.id, member.id), owner.id);
  await member.update({ assignedInstructorId: admin.id });
  await DeviceToken.create({ ownerType: 'staff', ownerId: admin.id, studioId: studio.id, token: 'admin-device', platform: 'ios' });

  const date = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const reservation = await Reservation.create({
    memberId: member.id, studioId: studio.id, salonId: salon.id, equipmentId: equipment.id, date, time: '12:00:00',
  });
  await reservationNotifications.scheduleRemindersForReservation(reservation, { studioId: studio.id, timeZone: studio.timezone });
  await reservationNotifications.notifySingleReservationCreated(reservation, { studioId: studio.id });
  await worker.processDueJobs({ now: new Date(Date.now() + 10 * 86400000) });
  const teacherRows = await Notification.findAll({
    where: { studioId: studio.id, recipientId: admin.id, recipientType: 'instructor' },
  });
  assert.deepStrictEqual(teacherRows.map((row) => row.type).sort(), ['class_reminder', 'reservation_confirmed']);
  const reminderJob = await NotificationJob.findOne({ where: { type: 'class_reminder', studioId: studio.id } });
  assert.strictEqual(reminderJob.processingState, 'done');
  assert.strictEqual(reminderJob.lastError, null);
  const sent = [];
  await push.processDuePushDeliveries({
    transport: { send: async (message) => { sent.push(message); } },
    now: new Date(Date.now() + 60000),
  });
  assert.strictEqual(sent.length, 2);
  for (const row of teacherRows) {
    const message = sent.find((item) => item.notificationId === row.id);
    assert.ok(message);
    assert.strictEqual(message.token, 'admin-device');
    assert.strictEqual(message.body, row.body);
  }

  const nextDate = new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10);
  const nextReservation = await Reservation.create({
    memberId: member.id, studioId: studio.id, salonId: salon.id, equipmentId: equipment.id, date: nextDate, time: '12:00:00',
  });
  await reservationNotifications.scheduleRemindersForReservation(nextReservation, { studioId: studio.id, timeZone: studio.timezone });
  await member.update({ assignedInstructorId: instructor.id });
  await worker.processDueJobs({ now: new Date(Date.now() + 10 * 86400000) });
  assert.strictEqual(await Notification.count({
    where: { studioId: studio.id, recipientId: admin.id, type: 'class_reminder' },
  }), 1, 'reassigned members must not generate a stale admin reminder');
  await member.update({ assignedInstructorId: admin.id });

  await packageNotifications.checkRemainingLessonsThreshold(member.id, { studioId: studio.id });
  const lessonPackage = await LessonPackage.create({ name: 'Package', lessonCount: 10, price: 100, studioId: studio.id });
  const today = await require('../services/instructorFeeHistoryService').getStudioLocalDate(studio.id);
  const expiresAt = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  await MemberLessonPackage.create({
    memberId: member.id, studioId: studio.id, lessonPackageId: lessonPackage.id,
    originalPrice: 100, finalPrice: 100, expiresAt,
  });
  await packageNotifications.checkPackageExpiry({ studioId: studio.id });
  await Attendance.create({
    memberId: member.id, studioId: studio.id, salonId: salon.id,
    date: new Date(Date.now() - 14 * 86400000), kind: 'completed', instructorId: admin.id,
  });
  await packageNotifications.checkMemberInactivity({ studioId: studio.id });
  await worker.processDueJobs({ now: new Date(Date.now() + 10 * 86400000) });
  for (const type of ['package_low_lessons', 'package_expiring', 'member_inactive']) {
    const rows = await Notification.findAll({ where: { studioId: studio.id, type } });
    const adminRows = rows.filter((row) => row.recipientId === admin.id);
    assert.strictEqual(adminRows.length, 1, `${type} must reach the dual-role recipient once`);
    assert.strictEqual(adminRows[0].recipientType, 'admin');
    assert.strictEqual(rows.filter((row) => row.recipientId === owner.id).length, 1);
    assert.strictEqual(rows.filter((row) => row.recipientId === outsider.id).length, 0);
  }
  const additionalPushes = [];
  await push.processDuePushDeliveries({
    transport: { send: async (message) => { additionalPushes.push(message); } },
    now: new Date(Date.now() + 60000),
  });
  assert.strictEqual(additionalPushes.length, 3, 'one push per dual-role package or inactivity notification');
  assert.ok(additionalPushes.every((message) => message.token === 'admin-device'));

  const adminInbox = response();
  await inbox.staffInbox(staffReq(admin, { query: { limit: '1', offset: '0' } }), adminInbox);
  assert.strictEqual(adminInbox.statusCode, 200);
  assert.strictEqual(adminInbox.body.total, 5);
  assert.strictEqual(adminInbox.body.notifications.length, 1);
  const unread = response();
  await inbox.staffUnreadCount(staffReq(admin), unread);
  assert.strictEqual(unread.body.unreadCount, 5);
  const readTeacher = response();
  await inbox.staffMarkRead(staffReq(admin, { params: { id: teacherRows[0].id } }), readTeacher);
  assert.strictEqual(readTeacher.statusCode, 200);
  const forbidden = response();
  await inbox.staffMarkRead(staffReq(outsider, { params: { id: teacherRows[1].id } }), forbidden);
  assert.strictEqual(forbidden.statusCode, 404);
  const adminRow = await Notification.findOne({ where: { studioId: studio.id, recipientId: admin.id, recipientType: 'admin' } });
  const staleInstructor = response();
  await inbox.staffMarkRead(staffReq(admin, { user: { id: admin.id, studioId: studio.id, role: 'instructor' }, params: { id: adminRow.id } }), staleInstructor);
  assert.strictEqual(staleInstructor.statusCode, 404);
  const otherInstructor = response();
  await inbox.staffMarkRead(staffReq(instructor, { params: { id: teacherRows[1].id } }), otherInstructor);
  assert.strictEqual(otherInstructor.statusCode, 404);
  const markAll = response();
  await inbox.staffMarkAllRead(staffReq(admin), markAll);
  assert.strictEqual(markAll.body.updated, 4);
  await inbox.staffUnreadCount(staffReq(admin), unread);
  assert.strictEqual(unread.body.unreadCount, 0);
  assert.strictEqual(await Notification.count({ where: { studioId: studio.id, recipientId: owner.id, readAt: null } }), 3);
  console.log('Admin teacher reminders, push, deduplication and isolated dual inbox passed.');
}

run().finally(async () => {
  await sequelize.close();
  for (const file of [dbPath, `${dbPath}-journal`, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.rmdirSync(tmpRoot);
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
