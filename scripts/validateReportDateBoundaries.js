const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'report-boundaries-'));
const dbPath = path.join(tmpRoot, 'validation.sqlite');
process.env.DB_PATH = dbPath;
process.env.JWT_SECRET = 'isolated-report-boundaries-secret';

const {
  sequelize, Studio, User, Salon, Equipment, MemberType, Member, LessonPackage,
  MemberLessonPackage, Attendance, Reservation, PaymentMethod,
} = require('../models');
const { buildAuthPayload, signAuthToken } = require('../utils/authToken');

async function run() {
  let server;
  try {
    await sequelize.sync();
    const studio = await Studio.create({
      name: 'Report studio', studioCode: 'report-studio', country: 'TR', currency: 'TRY',
      timezone: 'Europe/Istanbul', subscriptionStatus: 'active', subscriptionPlan: 'trial',
    });
    const otherStudio = await Studio.create({
      name: 'Other studio', studioCode: 'other-studio', country: 'TR', currency: 'TRY',
      timezone: 'UTC', subscriptionStatus: 'active', subscriptionPlan: 'trial',
    });
    const owner = await User.create({
      username: 'owner', password: 'hash', role: 'admin', studioId: studio.id, groupSessionFee: 25,
    });
    const salon = await Salon.create({ name: 'Main', type: 'Yoga', studioId: studio.id });
    const emptySalon = await Salon.create({ name: 'Empty', type: 'Yoga', studioId: studio.id });
    const equipment = await Equipment.create({ name: 'Mat', type: 'Mat', salonId: salon.id, studioId: studio.id });
    const type = await MemberType.create({ name: 'Group', color: '#112233', studioId: studio.id });
    const member = await Member.create({
      name: 'Member', phone: '+905551111111', memberTypeId: type.id,
      assignedSalonIds: [salon.id], studioId: studio.id,
    });
    const lessonPackage = await LessonPackage.create({ name: 'Package', lessonCount: 5, price: 100, studioId: studio.id });
    const method = await PaymentMethod.create({ name: 'Cash', studioId: studio.id });
    const otherType = await MemberType.create({ name: 'Other', color: '#112233', studioId: otherStudio.id });
    const otherMember = await Member.create({
      name: 'Other', phone: '+905552222222', memberTypeId: otherType.id, studioId: otherStudio.id,
    });
    const otherPackage = await LessonPackage.create({ name: 'Other', lessonCount: 5, price: 500, studioId: otherStudio.id });
    await MemberLessonPackage.create({
      memberId: otherMember.id, lessonPackageId: otherPackage.id, assignedAt: new Date('2026-01-10T12:00:00Z'),
      originalPrice: 500, finalPrice: 500, studioId: otherStudio.id,
    });

    const app = express();
    app.use(express.json());
    app.use('/settings/reports', require('../routes/settings/reports'));
    app.use('/settings/members', require('../routes/settings/members'));
    app.use('/settings/payments', require('../routes/settings/payments'));
    app.use('/settings/expenses', require('../routes/settings/expenses'));
    app.use('/settings/attendances', require('../routes/settings/attendances'));
    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const token = signAuthToken(buildAuthPayload(owner));
    async function request(expectedStatus, methodName, route, body) {
      const response = await fetch(base + route, {
        method: methodName,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let payload;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
      assert.strictEqual(response.status, expectedStatus, `${methodName} ${route}: ${JSON.stringify(payload)}`);
      return payload;
    }
    const report = (date, extra = '') => request(200, 'GET', `/settings/reports?startDate=${date}&endDate=${date}${extra}`);

    for (const test of [
      { zone: 'Europe/Istanbul', date: '2026-01-10', start: '2026-01-09T21:00:00Z', end: '2026-01-10T21:00:00Z' },
      { zone: 'America/New_York', date: '2026-03-08', start: '2026-03-08T05:00:00Z', end: '2026-03-09T04:00:00Z' },
      { zone: 'America/New_York', date: '2026-11-01', start: '2026-11-01T04:00:00Z', end: '2026-11-02T05:00:00Z' },
      { zone: 'America/Sao_Paulo', date: '2018-11-04', start: '2018-11-04T03:00:00Z', end: '2018-11-05T02:00:00Z' },
      { zone: 'America/Havana', date: '2020-11-01', start: '2020-11-01T04:00:00Z', end: '2020-11-02T05:00:00Z' },
    ]) {
      await studio.update({ timezone: test.zone });
      const start = Date.parse(test.start);
      const end = Date.parse(test.end);
      const timestamps = [start - 1, start, end - 1, end];
      for (const timestamp of timestamps) {
        await MemberLessonPackage.create({
          memberId: member.id, lessonPackageId: lessonPackage.id, assignedAt: new Date(timestamp),
          originalPrice: 100, finalPrice: 100, studioId: studio.id,
        });
        await Attendance.create({
          memberId: member.id, salonId: salon.id, date: new Date(timestamp),
          instructorId: owner.id, studioId: studio.id,
        });
      }
      const result = await report(test.date);
      assert.strictEqual(result.summary.soldPackageCount, 2, `${test.zone} ${test.date} package boundaries`);
      assert.strictEqual(result.summary.soldPackageRevenue, 200);
      assert.strictEqual(result.summary.totalAttendanceCount, 2, `${test.zone} ${test.date} attendance boundaries`);
      assert.strictEqual(result.instructorAttendanceBreakdown[0].attendanceCount, 2);
      const startOnly = await request(200, 'GET', `/settings/reports?startDate=${test.date}`);
      const endOnly = await request(200, 'GET', `/settings/reports?endDate=${test.date}`);
      assert.strictEqual(startOnly.summary.soldPackageCount, 3);
      assert.strictEqual(endOnly.summary.soldPackageCount, 3);
      const empty = await report(test.date, `&salonId=${emptySalon.id}`);
      assert.strictEqual(empty.summary.soldPackageCount, 0);
      assert.strictEqual(empty.summary.receivedPayments, 0);
      assert.strictEqual(empty.summary.totalAttendanceCount, 0);
      await MemberLessonPackage.destroy({ where: { studioId: studio.id } });
      await Attendance.destroy({ where: { studioId: studio.id } });
    }

    await studio.update({ timezone: 'Pacific/Apia' });
    for (const instant of ['2011-12-30T09:59:59.999Z', '2011-12-30T10:00:00.000Z']) {
      await MemberLessonPackage.create({
        memberId: member.id, lessonPackageId: lessonPackage.id, assignedAt: new Date(instant),
        originalPrice: 100, finalPrice: 100, studioId: studio.id,
      });
    }
    assert.strictEqual((await report('2011-12-30')).summary.soldPackageCount, 0);
    await MemberLessonPackage.destroy({ where: { studioId: studio.id } });

    await studio.update({ timezone: 'Europe/Istanbul' });
    const cardType = await MemberType.create({
      name: 'Card', color: '#AABBCC', isCardBased: true, cardUsageFee: 15, studioId: studio.id,
    });
    const cardMember = await Member.create({
      name: 'Card member', phone: '+905553333333', memberTypeId: cardType.id,
      assignedSalonIds: [salon.id], studioId: studio.id,
    });
    await Attendance.create({
      memberId: cardMember.id, salonId: salon.id, date: new Date('2026-01-10T12:00:00Z'),
      instructorId: owner.id, studioId: studio.id,
    });
    let cardReport = await report('2026-01-10');
    assert.strictEqual(cardReport.summary.totalCardBasedAttendanceCount, 1);
    assert.strictEqual(cardReport.summary.totalCardBasedRevenue, 15);
    await Attendance.destroy({ where: { memberId: cardMember.id, studioId: studio.id } });

    const emptyEquipment = await Equipment.create({ name: 'Empty mat', type: 'Mat', salonId: emptySalon.id, studioId: studio.id });
    const otherSalonReservation = await Reservation.create({
      memberId: member.id, salonId: emptySalon.id, equipmentId: emptyEquipment.id,
      date: '2026-01-10', time: '10:00', studioId: studio.id,
    });
    await Attendance.create({
      memberId: member.id, salonId: emptySalon.id, date: new Date('2026-01-10T10:00:00Z'),
      instructorId: owner.id, reservationId: otherSalonReservation.id, studioId: studio.id,
    });
    const emptyWithClass = await report('2026-01-10', `&salonId=${emptySalon.id}`);
    assert.strictEqual(emptyWithClass.summary.totalAttendanceCount, 0);
    assert.strictEqual(emptyWithClass.summary.estimatedInstructorCost, 25);
    await Attendance.destroy({ where: { studioId: studio.id } });
    await otherSalonReservation.destroy();

    const otherOwner = await User.create({ username: 'other', password: 'hash', role: 'admin', studioId: otherStudio.id });
    const otherToken = signAuthToken(buildAuthPayload(otherOwner));
    const noSalonResponse = await fetch(`${base}/settings/reports?startDate=2026-01-10&endDate=2026-01-10`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.strictEqual(noSalonResponse.status, 200);
    assert.strictEqual((await noSalonResponse.json()).summary.occupiedSlots, 0);
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const assignment = await request(200, 'POST', `/settings/members/${member.id}/lessonPackage`, { lessonPackageId: lessonPackage.id });
    let result = await report(today);
    assert.strictEqual(result.summary.soldPackageCount, 1, JSON.stringify(assignment));
    assert.strictEqual(result.summary.soldPackageRevenue, 100);
    assert.strictEqual(result.summary.totalDebt, 100);
    const row = await MemberLessonPackage.findOne({ where: { studioId: studio.id, memberId: member.id } });
    const packagePath = `/settings/members/${member.id}/assigned-lesson-packages/${row.id}`;
    await request(200, 'PUT', packagePath, { originalPrice: 80 });
    result = await report(today);
    assert.strictEqual(result.summary.soldPackageRevenue, 80);
    assert.strictEqual(result.summary.totalDebt, 80);

    const payment = await request(201, 'POST', '/settings/payments', {
      memberId: member.id, amount: 150, paymentMethodId: method.id, date: today,
    });
    result = await report(today);
    assert.strictEqual(result.summary.receivedPayments, 150);
    assert.strictEqual(result.summary.totalDebt, -70);
    const refund = await request(201, 'POST', `/settings/members/${member.id}/payment`, {
      amount: -20, paymentMethodId: method.id, date: today,
    });
    assert.strictEqual((await report(today)).summary.receivedPayments, 130);
    await request(200, 'PUT', `/settings/payments/${refund.id}`, { amount: -10 });
    assert.strictEqual((await report(today)).summary.receivedPayments, 140);
    await request(204, 'DELETE', `/settings/payments/${refund.id}`);
    assert.strictEqual((await report(today)).summary.receivedPayments, 150);
    await request(200, 'PUT', `/settings/payments/${payment.id}`, { amount: 130 });
    assert.strictEqual((await report(today)).summary.receivedPayments, 130);
    await request(204, 'DELETE', `/settings/payments/${payment.id}`);
    assert.strictEqual((await report(today)).summary.receivedPayments, 0);

    const expenseBody = { salonId: salon.id, title: 'Expense', amount: 40, category: 'test', date: today };
    const expense = await request(201, 'POST', '/settings/expenses', expenseBody);
    assert.strictEqual((await report(today)).summary.totalExpenses, 40);
    await request(200, 'PUT', `/settings/expenses/${expense.id}`, { ...expenseBody, amount: 60 });
    assert.strictEqual((await report(today)).summary.totalExpenses, 60);
    await request(204, 'DELETE', `/settings/expenses/${expense.id}`);
    assert.strictEqual((await report(today)).summary.totalExpenses, 0);

    await Reservation.create({
      memberId: member.id, salonId: salon.id, equipmentId: equipment.id, date: today, time: '10:00', studioId: studio.id,
    });
    const reservation = await Reservation.findOne({ where: { memberId: member.id, studioId: studio.id } });
    const outsideAttendance = await Attendance.create({
      memberId: member.id, salonId: salon.id, reservationId: reservation.id,
      instructorId: owner.id, date: new Date('2000-01-01T12:00:00Z'), studioId: studio.id,
    });
    result = await report(today);
    assert.strictEqual(result.summary.totalAttendanceCount, 0);
    assert.strictEqual(result.summary.estimatedInstructorCost, 25);
    await outsideAttendance.destroy();
    const attendance = await request(201, 'POST', '/settings/attendances', {
      memberId: member.id, salonId: salon.id, date: `${today}T10:00:00+03:00`, instructorId: owner.id,
    });
    result = await report(today);
    assert.strictEqual(result.summary.totalAttendanceCount, 1);
    assert.strictEqual(result.summary.estimatedInstructorCost, 25);
    await request(200, 'PUT', `/settings/attendances/${attendance.id}`, { salonId: salon.id, instructorId: owner.id });
    assert.strictEqual((await report(today)).summary.totalAttendanceCount, 1);
    await request(204, 'DELETE', `/settings/attendances/${attendance.id}`);
    result = await report(today);
    assert.strictEqual(result.summary.totalAttendanceCount, 0);
    assert.strictEqual(result.summary.estimatedInstructorCost, 0);
    const noShow = await request(201, 'POST', `/settings/members/${member.id}/attendance`, {
      kind: 'no_show', salonId: salon.id, date: today,
    });
    result = await report(today);
    assert.strictEqual(result.summary.totalAttendanceCount, 0);
    assert.strictEqual(result.summary.estimatedInstructorCost, 0);
    await request(204, 'DELETE', `/settings/attendances/${noShow.id}`);
    await request(204, 'DELETE', packagePath);
    result = await report(today);
    assert.strictEqual(result.summary.soldPackageCount, 0);
    assert.strictEqual(result.summary.soldPackageRevenue, 0);
    assert.strictEqual(result.summary.totalDebt, 0);
    console.log('Report date boundaries and mutation freshness passed.');
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await sequelize.close();
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(tmpRoot);
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
