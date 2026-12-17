const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'financial-mutations-'));
const dbPath = path.join(tmpRoot, 'validation.sqlite');
process.env.DB_PATH = dbPath;

const {
  sequelize, Studio, User, Salon, MemberType, Member, LessonPackage,
  MemberLessonPackage, Payment, PaymentMethod,
} = require('../models');
const members = require('../controllers/memberController');
const payments = require('../controllers/paymentController');

function response() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
  };
}

async function call(handler, user, body = {}, params = {}) {
  const res = response();
  await handler({ user, body, params, query: {} }, res);
  return res;
}

// Pause before the first transaction starts, after any preliminary reads.
async function interleave(start, between) {
  const original = sequelize.transaction;
  let release, started;
  const gate = new Promise((resolve) => { release = resolve; });
  const began = new Promise((resolve) => { started = resolve; });
  let held = false;
  try {
    sequelize.transaction = async function (options, callback) {
      if (!held) {
        held = true;
        assert.strictEqual(options.type, 'IMMEDIATE');
        started();
        await gate;
      }
      return original.call(this, options, callback);
    };
    const pending = start();
    const didStart = await Promise.race([began.then(() => true), pending.then(() => false)]);
    assert.ok(didStart, 'operation must begin an immediate transaction');
    await between();
    release();
    return await pending;
  } finally {
    release();
    sequelize.transaction = original;
  }
}

async function run() {
  await sequelize.sync({ force: true });
  const studio = await Studio.create({ name: 'A', studioCode: 'financial-a', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const otherStudio = await Studio.create({ name: 'B', studioCode: 'financial-b', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
  const owner = await User.create({ username: 'owner', password: 'hash', role: 'admin', studioId: studio.id });
  const otherOwner = await User.create({ username: 'other', password: 'hash', role: 'admin', studioId: otherStudio.id });
  const user = { id: owner.id, role: 'admin', studioId: studio.id, assignedSalonIds: [], permissions: [] };
  const otherUser = { id: otherOwner.id, role: 'admin', studioId: otherStudio.id, assignedSalonIds: [], permissions: [] };
  const salon = await Salon.create({ name: 'Salon', type: 'Yoga', studioId: studio.id });
  const type = await MemberType.create({ name: 'Package', color: '#AABBCC', studioId: studio.id });
  const otherType = await MemberType.create({ name: 'Other package', color: '#AABBCC', studioId: otherStudio.id });
  const pkg = await LessonPackage.create({ name: 'Package', lessonCount: 5, price: 100, studioId: studio.id });
  const method = await PaymentMethod.create({ name: 'Cash', studioId: studio.id });
  const otherMethod = await PaymentMethod.create({ name: 'Card', studioId: studio.id });
  let phone = 1000000000;
  const makeMember = (debt = 100) => Member.create({
    name: 'Member', phone: `+90${phone++}`, memberTypeId: type.id, studioId: studio.id,
    assignedSalonIds: [salon.id], remainingLessons: 5, totalDebt: debt,
  });
  const makeAssignment = (member) => MemberLessonPackage.create({
    memberId: member.id, lessonPackageId: pkg.id, studioId: studio.id,
    assignedAt: new Date(), originalPrice: 100, finalPrice: 100,
  });
  const makePayment = (member, amount = 50) => Payment.create({
    memberId: member.id, paymentMethodId: method.id, amount, date: '2026-01-01', studioId: studio.id,
  });
  const debt = async (member) => Number((await Member.findByPk(member.id)).totalDebt);
  const pay = (member, amount = 30) => call(payments.createPayment, user, {
    memberId: member.id, amount, paymentMethodId: method.id, date: '2026-01-01',
  });
  const assign = (member) => call(members.addLessonPackage, user, { lessonPackageId: pkg.id }, { id: member.id });
  const editPayment = (payment, amount) => call(payments.updatePayment, user, { amount }, { id: payment.id });
  const deletePayment = (payment) => call(payments.deletePayment, user, {}, { id: payment.id });
  const editPackage = (member, assignment, body) => call(members.updateAssignedLessonPackage, user, body, {
    memberId: member.id, assignedPackageId: assignment.id,
  });
  const deletePackage = (member, assignment) => call(members.deleteAssignedLessonPackage, user, {}, {
    memberId: member.id, assignedPackageId: assignment.id,
  });

  for (const kind of ['payment edit', 'payment delete', 'package edit', 'package delete']) {
    const member = await makeMember();
    const record = kind.startsWith('payment') ? await makePayment(member) : await makeAssignment(member);
    const operation = {
      'payment edit': () => editPayment(record, 70),
      'payment delete': () => deletePayment(record),
      'package edit': () => editPackage(member, record, { discountType: 'amount', discountValue: 50 }),
      'package delete': () => deletePackage(member, record),
    }[kind];
    const expected = { 'payment edit': 50, 'payment delete': 120, 'package edit': 20, 'package delete': -30 }[kind];
    const result = await interleave(operation, async () => {
      assert.strictEqual((await pay(member)).statusCode, 201);
    });
    assert.strictEqual(result.statusCode, kind.endsWith('delete') ? 204 : 200, JSON.stringify(result.body));
    assert.strictEqual(await debt(member), expected, kind);
    if (kind === 'package edit') assert.strictEqual(Number(result.body.memberTotalDebt), expected);
    assert.strictEqual((await Member.findByPk(member.id)).remainingLessons, kind === 'package delete' ? 0 : 5);
  }
  console.log('All four corrections preserve a concurrent payment and lesson balances');

  for (const kind of ['payment edit', 'payment delete', 'package edit', 'package delete']) {
    const member = await makeMember();
    const record = kind.startsWith('payment') ? await makePayment(member) : await makeAssignment(member);
    const operation = {
      'payment edit': () => editPayment(record, 70),
      'payment delete': () => deletePayment(record),
      'package edit': () => editPackage(member, record, { discountType: 'amount', discountValue: 50 }),
      'package delete': () => deletePackage(member, record),
    }[kind];
    const expected = { 'payment edit': 180, 'payment delete': 250, 'package edit': 150, 'package delete': 100 }[kind];
    const result = await interleave(operation, async () => {
      assert.strictEqual((await assign(member)).statusCode, 200);
    });
    assert.strictEqual(result.statusCode, kind.endsWith('delete') ? 204 : 200);
    assert.strictEqual(await debt(member), expected, kind);
    assert.strictEqual((await Member.findByPk(member.id)).remainingLessons, kind === 'package delete' ? 5 : 10);
  }
  console.log('All four corrections preserve a concurrent package assignment');

  {
    const member = await makeMember();
    const first = await makePayment(member);
    const second = await makePayment(member);
    const results = await Promise.all([editPayment(first, 70), editPayment(second, 80)]);
    assert.deepStrictEqual(results.map((result) => result.statusCode), [200, 200]);
    assert.strictEqual(await debt(member), 50);
  }
  {
    const member = await makeMember();
    const payment = await makePayment(member);
    const later = await interleave(() => editPayment(payment, 100), async () => {
      assert.strictEqual((await editPayment(payment, 70)).statusCode, 200);
    });
    assert.strictEqual(later.statusCode, 200);
    assert.strictEqual(Number((await Payment.findByPk(payment.id)).amount), 100);
    assert.strictEqual(await debt(member), 50);
  }
  {
    const member = await makeMember();
    const payment = await makePayment(member);
    const later = await interleave(() => deletePayment(payment), async () => {
      assert.strictEqual((await deletePayment(payment)).statusCode, 204);
    });
    assert.strictEqual(later.statusCode, 404);
    assert.strictEqual(await debt(member), 150);
    assert.strictEqual(await Payment.findByPk(payment.id), null);
  }
  {
    const member = await makeMember();
    const assignment = await makeAssignment(member);
    const later = await interleave(() => deletePackage(member, assignment), async () => {
      assert.strictEqual((await deletePackage(member, assignment)).statusCode, 204);
    });
    assert.strictEqual(later.statusCode, 409);
    assert.strictEqual(await debt(member), 0);
    assert.strictEqual((await Member.findByPk(member.id)).remainingLessons, 0);
  }
  console.log('Same-record edits serialize and duplicate deletions reverse only once');

  {
    const member = await makeMember();
    const assignment = await makeAssignment(member);
    const stale = await interleave(() => editPackage(member, assignment, { originalPrice: 110 }), async () => {
      assert.strictEqual((await editPackage(member, assignment, { discountType: 'percent', discountValue: 0 })).statusCode, 200);
    });
    assert.strictEqual(stale.statusCode, 409);
    const row = await MemberLessonPackage.findByPk(assignment.id);
    assert.strictEqual(row.discountType, 'percent');
    assert.strictEqual(Number(row.discountValue), 0);
    assert.strictEqual(Number(row.finalPrice), 100);
    assert.strictEqual(await debt(member), 100);
  }
  {
    const member = await makeMember();
    const assignment = await makeAssignment(member);
    await assignment.update({ discountType: 'percent', discountValue: null });
    const stale = await interleave(() => editPackage(member, assignment, { originalPrice: 110 }), async () => {
      assert.strictEqual((await editPackage(member, assignment, { discountValue: 0 })).statusCode, 200);
    });
    assert.strictEqual(stale.statusCode, 409);
    const row = await MemberLessonPackage.findByPk(assignment.id);
    assert.strictEqual(row.discountType, 'percent');
    assert.strictEqual(Number(row.discountValue), 0);
    assert.strictEqual(await debt(member), 100);
  }
  {
    const member = await makeMember();
    const assignment = await makeAssignment(member);
    const deleted = await interleave(() => deletePackage(member, assignment), async () => {
      assert.strictEqual((await editPackage(member, assignment, { discountType: 'amount', discountValue: 50 })).statusCode, 200);
    });
    assert.strictEqual(deleted.statusCode, 204);
    assert.strictEqual(await debt(member), 0);
    assert.strictEqual((await Member.findByPk(member.id)).remainingLessons, 0);
  }
  console.log('Null-sensitive package conflict and edit-before-delete handled');

  {
    const member = await makeMember();
    const payment = await makePayment(member);
    const result = await call(payments.updatePayment, user, {
      paymentMethodId: otherMethod.id, date: '2026-02-02',
    }, { id: payment.id });
    assert.strictEqual(result.statusCode, 200);
    assert.strictEqual(Number(result.body.amount), 50);
    assert.strictEqual(result.body.paymentMethodId, otherMethod.id);
    assert.strictEqual(result.body.date, '2026-02-02');
    assert.strictEqual(await debt(member), 100);
  }

  for (const kind of ['payment edit', 'payment delete', 'package edit', 'package delete']) {
    const member = await makeMember();
    const record = kind.startsWith('payment') ? await makePayment(member) : await makeAssignment(member);
    const originalUpdate = Member.update;
    try {
      Member.update = async function (values, options) {
        const result = await originalUpdate.call(this, values, options);
        if (options.transaction && Number(options.where?.id) === member.id && Object.hasOwn(values, 'totalDebt')) {
          return [0];
        }
        return result;
      };
      if (kind === 'package delete') {
        await assert.rejects(() => deletePackage(member, record), /Member not found/);
      } else {
        const result = kind === 'payment edit' ? await editPayment(record, 70)
          : kind === 'payment delete' ? await deletePayment(record)
            : await editPackage(member, record, { discountType: 'amount', discountValue: 50 });
        assert.ok(result.statusCode >= 400, `${kind} must report failure`);
      }
      assert.strictEqual(await debt(member), 100, `${kind}: balance rolled back`);
      assert.strictEqual((await Member.findByPk(member.id)).remainingLessons, 5, `${kind}: lessons rolled back`);
      if (kind.startsWith('payment')) {
        assert.strictEqual(Number((await Payment.findByPk(record.id)).amount), 50, `${kind}: payment rolled back`);
      } else {
        assert.strictEqual(Number((await MemberLessonPackage.findByPk(record.id)).finalPrice), 100, `${kind}: assignment rolled back`);
      }
    } finally {
      Member.update = originalUpdate;
    }
  }
  console.log('All four corrections roll back record, debt and lessons on balance update failure');

  for (const kind of ['payment edit', 'payment delete', 'package edit', 'package delete']) {
    const member = await makeMember();
    const record = kind.startsWith('payment') ? await makePayment(member) : await makeAssignment(member);
    const model = kind.startsWith('payment') ? Payment : MemberLessonPackage;
    const methodName = kind.endsWith('edit') ? 'update' : 'destroy';
    const original = model[methodName];
    try {
      model[methodName] = async function (...args) {
        await original.apply(this, args);
        return methodName === 'update' ? [0] : 0;
      };
      const result = kind === 'payment edit' ? await editPayment(record, 70)
        : kind === 'payment delete' ? await deletePayment(record)
          : kind === 'package edit' ? await editPackage(member, record, { discountType: 'amount', discountValue: 50 })
            : await deletePackage(member, record);
      assert.strictEqual(result.statusCode, kind.startsWith('package') ? 409 : 500);
      assert.strictEqual(await debt(member), 100);
      assert.strictEqual((await Member.findByPk(member.id)).remainingLessons, 5);
      if (kind.startsWith('payment')) {
        assert.strictEqual(Number((await Payment.findByPk(record.id)).amount), 50);
      } else {
        assert.strictEqual(Number((await MemberLessonPackage.findByPk(record.id)).finalPrice), 100);
      }
    } finally {
      model[methodName] = original;
    }
  }
  console.log('Zero affected record counts cause rollback and surface conflicts or errors');

  {
    const member = await makeMember();
    const payment = await makePayment(member);
    const assignment = await makeAssignment(member);
    assert.strictEqual((await call(payments.updatePayment, otherUser, { amount: 70 }, { id: payment.id })).statusCode, 404);
    assert.strictEqual((await call(payments.deletePayment, otherUser, {}, { id: payment.id })).statusCode, 404);
    assert.strictEqual((await call(members.updateAssignedLessonPackage, otherUser, { originalPrice: 70 }, {
      memberId: member.id, assignedPackageId: assignment.id,
    })).statusCode, 404);
    assert.strictEqual((await call(members.deleteAssignedLessonPackage, otherUser, {}, {
      memberId: member.id, assignedPackageId: assignment.id,
    })).statusCode, 404);
    assert.strictEqual(await debt(member), 100);
    assert.ok(await Payment.findByPk(payment.id));
    assert.ok(await MemberLessonPackage.findByPk(assignment.id));
  }
  console.log('All four corrections preserve studio isolation');
  {
    const otherMember = await Member.create({
      name: 'Other', phone: `+90${phone++}`, memberTypeId: otherType.id, studioId: otherStudio.id,
      assignedSalonIds: [], remainingLessons: 0, totalDebt: 100,
    });
    const inconsistent = await Payment.create({
      memberId: otherMember.id, paymentMethodId: method.id, amount: 50, date: '2026-01-01', studioId: studio.id,
    });
    assert.strictEqual((await editPayment(inconsistent, 70)).statusCode, 404);
    assert.strictEqual((await deletePayment(inconsistent)).statusCode, 404);
    assert.strictEqual(Number((await Payment.findByPk(inconsistent.id)).amount), 50);
    assert.strictEqual(await debt(otherMember), 100);
  }
  console.log('Inconsistent cross-studio payment records are not modified');
}

async function main() {
  try {
    await run();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    fs.rmdirSync(tmpRoot);
  }
}

main();
