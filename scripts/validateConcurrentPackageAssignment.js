const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'package-assignment-race-'));
process.env.DB_PATH = path.join(tmpRoot, 'validation.sqlite');

const {
  sequelize, Studio, User, Salon, MemberType, Member, LessonPackage,
  MemberLessonPackage, Payment, PaymentMethod, Attendance,
} = require('../models');
const memberController = require('../controllers/memberController');
const paymentController = require('../controllers/paymentController');
const attendanceController = require('../controllers/attendanceController');
const packageNotifications = require('../services/packageNotificationService');

function response() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
  };
}

async function call(handler, user, body, params = {}) {
  const res = response();
  await handler({ user, body, params, query: {} }, res);
  return res;
}

async function run() {
  await sequelize.sync({ force: true });
  const studio = await Studio.create({ name: 'A', studioCode: 'race-a', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const otherStudio = await Studio.create({ name: 'B', studioCode: 'race-b', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const owner = await User.create({ username: 'owner', password: 'hash', role: 'admin', studioId: studio.id });
  const user = { id: owner.id, role: 'admin', studioId: studio.id, assignedSalonIds: [], permissions: [] };
  const salon = await Salon.create({ name: 'Salon', type: 'Yoga', studioId: studio.id });
  const type = await MemberType.create({ name: 'Package', color: '#AABBCC', studioId: studio.id });
  const pkg = await LessonPackage.create({ name: 'Package', lessonCount: 5, price: 100, studioId: studio.id });
  const otherPkg = await LessonPackage.create({ name: 'Other', lessonCount: 5, price: 100, studioId: otherStudio.id });
  const method = await PaymentMethod.create({ name: 'Cash', studioId: studio.id });
  const otherMethod = await PaymentMethod.create({ name: 'Other cash', studioId: otherStudio.id });
  let phone = 1000000000;
  const member = (debt = 0, lessons = 0) => Member.create({
    name: 'Member', phone: `+90${phone++}`, memberTypeId: type.id,
    assignedSalonIds: [salon.id], remainingLessons: lessons, totalDebt: debt, studioId: studio.id,
  });
  const assign = (id, body = {}) => call(memberController.addLessonPackage, user, { lessonPackageId: pkg.id, ...body }, { id });
  const pay = (id, amount) => call(paymentController.createPayment, user, {
    memberId: id, amount, paymentMethodId: method.id, date: '2026-12-01',
  });
  const payMember = (id, amount) => call(memberController.addPayment, user, {
    amount, paymentMethodId: method.id, date: '2026-12-01',
  }, { id });

  // Hold the initial member snapshots so neither assignment can see the other's write.
  const raced = await member();
  const originalFindOne = Member.findOne;
  const originalNotify = packageNotifications.notifyPackageAssigned;
  let snapshots = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let notificationCount = 0;
  try {
    Member.findOne = async function (options) {
      const result = await originalFindOne.call(this, options);
      if (!options.transaction && Number(options.where?.id) === raced.id && snapshots < 2) {
        snapshots++;
        if (snapshots === 2) release();
        await gate;
      }
      return result;
    };
    packageNotifications.notifyPackageAssigned = async (...args) => {
      notificationCount++;
      return originalNotify(...args);
    };
    const results = await Promise.all([assign(raced.id), assign(raced.id)]);
    assert.deepStrictEqual(results.map((r) => r.statusCode), [200, 200], JSON.stringify(results));
    const updated = await Member.findByPk(raced.id);
    assert.strictEqual(Number(updated.totalDebt), 200, 'two 100-unit assignments must yield 200 debt');
    assert.strictEqual(updated.remainingLessons, 10);
    assert.deepStrictEqual(results.map((r) => Number(r.body.memberTotalDebt)).sort((a, b) => a - b), [100, 200]);
    assert.strictEqual(await MemberLessonPackage.count({ where: { memberId: raced.id, studioId: studio.id } }), 2);
    assert.strictEqual(notificationCount, 2);
  } finally {
    Member.findOne = originalFindOne;
    packageNotifications.notifyPackageAssigned = originalNotify;
  }
  console.log('Concurrent assignments retain both charges, lessons, responses and notifications');

  // A payment committed after the assignment's initial read must not be overwritten.
  const paid = await member(100);
  let observed;
  let continueAssignment;
  const readObserved = new Promise((resolve) => { observed = resolve; });
  const continueGate = new Promise((resolve) => { continueAssignment = resolve; });
  try {
    let held = false;
    Member.findOne = async function (options) {
      const result = await originalFindOne.call(this, options);
      if (!held && !options.transaction && Number(options.where?.id) === paid.id) {
        held = true;
        observed();
        await continueGate;
      }
      return result;
    };
    const pending = assign(paid.id);
    await readObserved;
    const payment = await pay(paid.id, 50);
    assert.strictEqual(payment.statusCode, 201, JSON.stringify(payment.body));
    continueAssignment();
    const result = await pending;
    assert.strictEqual(result.statusCode, 200, JSON.stringify(result.body));
    assert.strictEqual(Number((await Member.findByPk(paid.id)).totalDebt), 150);
    assert.strictEqual(Number(result.body.memberTotalDebt), 150);
    assert.strictEqual(await Payment.count({ where: { memberId: paid.id } }), 1);
  } finally {
    continueAssignment();
    Member.findOne = originalFindOne;
  }
  console.log('Assignment incorporates a payment committed after its initial read');

  const newlyCredited = await member();
  let creditRead;
  let continueCreditedAssignment;
  const creditObserved = new Promise((resolve) => { creditRead = resolve; });
  const creditGate = new Promise((resolve) => { continueCreditedAssignment = resolve; });
  try {
    let held = false;
    Member.findOne = async function (options) {
      const result = await originalFindOne.call(this, options);
      if (!held && !options.transaction && Number(options.where?.id) === newlyCredited.id) {
        held = true;
        creditRead();
        await creditGate;
      }
      return result;
    };
    const pending = assign(newlyCredited.id);
    await creditObserved;
    assert.strictEqual((await pay(newlyCredited.id, 250)).statusCode, 201);
    continueCreditedAssignment();
    const result = await pending;
    assert.strictEqual(result.statusCode, 400);
    assert.strictEqual(result.body.error, 'totalDebt cannot be negative');
    assert.strictEqual(Number((await Member.findByPk(newlyCredited.id)).totalDebt), -250);
    assert.strictEqual(await MemberLessonPackage.count({ where: { memberId: newlyCredited.id } }), 0);
  } finally {
    continueCreditedAssignment();
    Member.findOne = originalFindOne;
  }
  console.log('Assignment checks existing credit against the transaction balance');

  for (const [name, makePayment] of [['settings', pay], ['member', payMember]]) {
    const target = await member(100);
    let paymentRead;
    let continuePayment;
    const observed = new Promise((resolve) => { paymentRead = resolve; });
    const paymentGate = new Promise((resolve) => { continuePayment = resolve; });
    try {
      let held = false;
      Member.findOne = async function (options) {
        const result = await originalFindOne.call(this, options);
        if (!held && !options.transaction && Number(options.where?.id) === target.id) {
          held = true;
          paymentRead();
          await paymentGate;
        }
        return result;
      };
      const pending = makePayment(target.id, 50);
      await observed;
      const assignment = await assign(target.id);
      assert.strictEqual(assignment.statusCode, 200, JSON.stringify(assignment.body));
      continuePayment();
      const result = await pending;
      assert.strictEqual(result.statusCode, 201, JSON.stringify(result.body));
      assert.strictEqual(Number((await Member.findByPk(target.id)).totalDebt), 150, `${name}: payment must not overwrite assignment`);
      assert.strictEqual(await Payment.count({ where: { memberId: target.id } }), 1);
      assert.strictEqual(await MemberLessonPackage.count({ where: { memberId: target.id } }), 1);
    } finally {
      continuePayment();
      Member.findOne = originalFindOne;
    }

    const refundTarget = await member(-100);
    let refundRead;
    let continueRefund;
    const refundObserved = new Promise((resolve) => { refundRead = resolve; });
    const refundGate = new Promise((resolve) => { continueRefund = resolve; });
    try {
      let held = false;
      Member.findOne = async function (options) {
        const result = await originalFindOne.call(this, options);
        if (!held && !options.transaction && Number(options.where?.id) === refundTarget.id) {
          held = true;
          refundRead();
          await refundGate;
        }
        return result;
      };
      const pending = makePayment(refundTarget.id, -30);
      await refundObserved;
      const assignment = await assign(refundTarget.id);
      assert.strictEqual(assignment.statusCode, 200);
      continueRefund();
      const refund = await pending;
      assert.strictEqual(refund.statusCode, 400, `${name}: spent credit cannot be refunded`);
      assert.strictEqual(Number((await Member.findByPk(refundTarget.id)).totalDebt), 0);
      assert.strictEqual(await Payment.count({ where: { memberId: refundTarget.id } }), 0);
    } finally {
      continueRefund();
      Member.findOne = originalFindOne;
    }
  }
  console.log('Both payment endpoints preserve assignments and revalidate refund credit after stale reads');

  async function racePaymentReads(target, first, second, amount) {
    let reads = 0;
    let releaseReads;
    const gate = new Promise((resolve) => { releaseReads = resolve; });
    try {
      Member.findOne = async function (options) {
        const result = await originalFindOne.call(this, options);
        if (!options.transaction && Number(options.where?.id) === target.id && reads < 2) {
          reads++;
          if (reads === 2) releaseReads();
          await gate;
        }
        return result;
      };
      return await Promise.all([first(target.id, amount), second(target.id, amount)]);
    } finally {
      releaseReads();
      Member.findOne = originalFindOne;
    }
  }
  const simultaneousPayments = await member(100);
  const payments = await racePaymentReads(simultaneousPayments, pay, payMember, 60);
  assert.deepStrictEqual(payments.map((r) => r.statusCode), [201, 201], JSON.stringify(payments));
  assert.strictEqual(Number((await Member.findByPk(simultaneousPayments.id)).totalDebt), -20);
  assert.strictEqual(await Payment.count({ where: { memberId: simultaneousPayments.id } }), 2);

  for (const [first, second] of [[pay, pay], [payMember, payMember], [pay, payMember]]) {
    const simultaneousRefunds = await member(-100);
    const refunds = await racePaymentReads(simultaneousRefunds, first, second, -70);
    assert.deepStrictEqual(refunds.map((r) => r.statusCode).sort(), [201, 400]);
    assert.strictEqual(Number((await Member.findByPk(simultaneousRefunds.id)).totalDebt), -30);
    assert.strictEqual(await Payment.count({ where: { memberId: simultaneousRefunds.id } }), 1);
  }
  console.log('Concurrent payments preserve credit and concurrent refunds cannot overspend it');

  for (const [name, makePayment] of [['settings', pay], ['member', payMember]]) {
    const target = await member(100);
    const originalUpdate = Member.update;
    try {
      Member.update = async function (values, options) {
        if (options.transaction && Number(options.where?.id) === target.id) throw new Error('injected balance failure');
        return originalUpdate.call(this, values, options);
      };
      const result = await makePayment(target.id, 30);
      assert.ok(result.statusCode >= 400, `${name}: balance failure must be surfaced`);
      assert.strictEqual(Number((await Member.findByPk(target.id)).totalDebt), 100);
      assert.strictEqual(await Payment.count({ where: { memberId: target.id } }), 0, `${name}: payment record must roll back`);
    } finally {
      Member.update = originalUpdate;
    }
    const originalCreate = Payment.create;
    try {
      Payment.create = async function (...args) {
        await originalCreate.call(this, ...args);
        throw new Error('injected payment failure');
      };
      const result = await makePayment(target.id, 30);
      assert.ok(result.statusCode >= 400, `${name}: payment failure must be surfaced`);
      assert.strictEqual(Number((await Member.findByPk(target.id)).totalDebt), 100);
      assert.strictEqual(await Payment.count({ where: { memberId: target.id } }), 0);
    } finally {
      Payment.create = originalCreate;
    }
  }
  console.log('Both endpoints roll back on payment or balance failure');

  const credited = await member(-50, 2);
  const discounted = await assign(credited.id, { discountType: 'percent', discountValue: 25 });
  assert.strictEqual(discounted.statusCode, 200);
  assert.strictEqual(Number(discounted.body.memberTotalDebt), 25);
  assert.strictEqual(discounted.body.memberRemainingLessons, 7);
  const remainingCredit = await member(-150);
  const rejected = await assign(remainingCredit.id);
  assert.strictEqual(rejected.statusCode, 400);
  assert.strictEqual(Number((await Member.findByPk(remainingCredit.id)).totalDebt), -150);
  assert.strictEqual(await MemberLessonPackage.count({ where: { memberId: remainingCredit.id } }), 0);
  const foreignPackage = await assign(credited.id, { lessonPackageId: otherPkg.id });
  assert.strictEqual(foreignPackage.statusCode, 404);
  const foreignMember = await Member.create({
    name: 'Other', phone: `+90${phone++}`, memberTypeId: type.id,
    assignedSalonIds: [], remainingLessons: 0, totalDebt: 0, studioId: otherStudio.id,
  });
  assert.strictEqual((await assign(foreignMember.id)).statusCode, 404);
  assert.strictEqual(Number((await Member.findByPk(foreignMember.id)).totalDebt), 0);
  assert.strictEqual((await pay(foreignMember.id, 30)).statusCode, 404);
  assert.strictEqual((await payMember(foreignMember.id, 30)).statusCode, 404);
  for (const [handler, params] of [
    [paymentController.createPayment, {}],
    [memberController.addPayment, { id: credited.id }],
  ]) {
    const result = await call(handler, user, {
      memberId: credited.id, amount: 10, paymentMethodId: otherMethod.id, date: '2026-12-01',
    }, params);
    assert.strictEqual(result.statusCode, 404);
  }
  assert.strictEqual(Number((await Member.findByPk(credited.id)).totalDebt), 25);
  assert.strictEqual(await Payment.count({ where: { memberId: credited.id } }), 0);
  console.log('Discounts, existing credit validation and studio isolation preserved');

  const concurrentAttendance = await member(0, 2);
  const [assignment, noShow] = await Promise.all([
    assign(concurrentAttendance.id),
    call(attendanceController.addAttendance, user, {
      memberId: concurrentAttendance.id, salonId: salon.id, date: '2026-12-01', kind: 'no_show',
    }),
  ]);
  assert.strictEqual(assignment.statusCode, 200, JSON.stringify(assignment.body));
  assert.strictEqual(noShow.statusCode, 201, JSON.stringify(noShow.body));
  const after = await Member.findByPk(concurrentAttendance.id);
  assert.strictEqual(Number(after.totalDebt), 100);
  assert.strictEqual(after.remainingLessons, 6);
  assert.strictEqual(await Attendance.count({ where: { memberId: concurrentAttendance.id, kind: 'no_show' } }), 1);
  console.log('Concurrent no-show and assignment preserve debt and lessons');
}

async function main() {
  try {
    await run();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
    if (fs.existsSync(process.env.DB_PATH)) fs.unlinkSync(process.env.DB_PATH);
    fs.rmdirSync(tmpRoot);
  }
}

main();
