const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-progress-validation-'));
const dbPath = path.join(tmpRoot, 'validation.sqlite');
process.env.DB_PATH = dbPath;
process.env.JWT_SECRET = 'isolated-setup-progress-validation-secret';

const {
  sequelize, Studio, User, Salon, Equipment, MemberType, PaymentMethod, LessonPackage,
} = require('../models');
const { buildAuthPayload, signAuthToken } = require('../utils/authToken');

async function run() {
  let server;
  try {
    await sequelize.sync();
    const app = express();
    app.use(express.json());
    app.use('/register', require('../routes/register'));
    app.use('/settings/studio/onboarding', require('../routes/settings/studio-onboarding'));
    app.use('/settings/studio/setup-progress', require('../routes/settings/studio-setup-progress'));
    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    async function request(method, url, token, body) {
      const response = await fetch(base + url, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: response.status, data };
    }
    async function expectStatus(status, ...args) {
      const response = await request(...args);
      assert.strictEqual(response.status, status, `${args[0]} ${args[1]}: ${JSON.stringify(response.data)}`);
      return response.data;
    }

    const registration = {
      studioName: 'Progress Studio', country: 'TR', currency: 'TRY',
      timezone: 'Europe/Istanbul', adminUsername: 'owner', adminPassword: '123456',
    };
    const first = await expectStatus(201, 'POST', '/register', null, registration);
    const second = await expectStatus(201, 'POST', '/register', null, {
      ...registration, studioName: 'Other Studio', adminUsername: 'other',
    });
    const studioId = first.studio.id;
    const otherStudioId = second.studio.id;
    const url = '/settings/studio/setup-progress';
    const progress = (token = first.token, suffix = '') => expectStatus(200, 'GET', url + suffix, token);
    const fresh = await progress();
    assert.deepStrictEqual(fresh, {
      studioId,
      requirements: {
        salons: false,
        equipment: false,
        memberTypes: false,
        paymentMethods: false,
        lessonPackages: false,
        teachingUsers: true,
      },
      completedCount: 1,
      totalCount: 6,
      progressPercent: 17,
      reservationSetupReady: false,
      setupCompleted: false,
      legacyOnboardingCompleted: false,
    });
    await expectStatus(401, 'GET', url);
    const owner = await User.findByPk(first.user.id);
    const forged = jwt.sign({ ...buildAuthPayload(owner), studioId: otherStudioId }, process.env.JWT_SECRET);
    await expectStatus(401, 'GET', url, forged);
    assert.deepStrictEqual(await progress(first.token, `?studioId=${otherStudioId}`), fresh);

    const instructor = await User.create({
      username: 'instructor', password: 'hash', role: 'instructor', studioId, permissions: [],
    });
    const instructorToken = signAuthToken(buildAuthPayload(instructor));
    assert.deepStrictEqual(await progress(instructorToken), fresh);

    const salon = await Salon.create({ name: 'Main', type: 'Yoga', studioId });
    const otherSalon = await Salon.create({ name: 'Other', type: 'Yoga', studioId: otherStudioId });
    let result = await progress();
    assert.strictEqual(result.completedCount, 2);
    assert.strictEqual(result.progressPercent, 33);
    assert.strictEqual(result.reservationSetupReady, false);

    const equipment = await Equipment.create({
      name: 'Cross-studio link', type: 'Mat', salonId: otherSalon.id, studioId,
    });
    result = await progress();
    assert.strictEqual(result.requirements.equipment, true);
    assert.strictEqual(result.completedCount, 3);
    assert.strictEqual(result.progressPercent, 50);
    assert.strictEqual(result.reservationSetupReady, false);
    await equipment.update({ salonId: salon.id, type: 'Invalid' });
    assert.strictEqual((await progress()).reservationSetupReady, false);
    await equipment.update({ type: 'Mat' });
    assert.strictEqual((await progress()).reservationSetupReady, true);
    await sequelize.query('PRAGMA foreign_keys = OFF');
    try {
      await equipment.update({ salonId: 999999 });
    } finally {
      await sequelize.query('PRAGMA foreign_keys = ON');
    }
    assert.strictEqual((await progress()).reservationSetupReady, false);
    await equipment.update({ salonId: salon.id });
    assert.strictEqual((await progress()).reservationSetupReady, true);

    const memberType = await MemberType.create({ name: 'Group', color: '#123456', studioId });
    const paymentMethod = await PaymentMethod.create({ name: 'Cash', studioId });
    const lessonPackage = await LessonPackage.create({ name: 'Pack', lessonCount: 1, price: 100, studioId });
    result = await progress();
    assert.deepStrictEqual(result.requirements, {
      salons: true,
      equipment: true,
      memberTypes: true,
      paymentMethods: true,
      lessonPackages: true,
      teachingUsers: true,
    });
    assert.strictEqual(result.completedCount, 6);
    assert.strictEqual(result.progressPercent, 100);
    assert.strictEqual(result.setupCompleted, true);
    assert.strictEqual(result.reservationSetupReady, true);
    assert.strictEqual(result.legacyOnboardingCompleted, false);

    const otherProgress = await progress(second.token);
    assert.strictEqual(otherProgress.studioId, otherStudioId);
    assert.strictEqual(otherProgress.completedCount, 2);
    assert.strictEqual(otherProgress.requirements.equipment, false);
    assert.strictEqual(otherProgress.requirements.memberTypes, false);
    assert.strictEqual(otherProgress.reservationSetupReady, false);

    await lessonPackage.destroy();
    result = await progress();
    assert.strictEqual(result.requirements.lessonPackages, false);
    assert.strictEqual(result.completedCount, 5);
    assert.strictEqual(result.progressPercent, 83);
    assert.strictEqual(result.setupCompleted, false);
    assert.strictEqual(result.reservationSetupReady, true);

    await Studio.update({
      onboardingCompleted: true, onboardingStep: 'completed',
      subscriptionStatus: 'trial', trialEndsAt: new Date('2000-01-01T00:00:00Z'),
    }, { where: { id: studioId } });
    result = await progress(instructorToken);
    assert.strictEqual(result.legacyOnboardingCompleted, true);
    assert.strictEqual(result.setupCompleted, false);
    assert.strictEqual((await expectStatus(200, 'GET', '/settings/studio/onboarding', first.token)).onboardingCompleted, true);

    await equipment.destroy();
    result = await progress();
    assert.strictEqual(result.requirements.equipment, false);
    assert.strictEqual(result.reservationSetupReady, false);
    assert.strictEqual(result.legacyOnboardingCompleted, true);
    assert.strictEqual(await MemberType.count({ where: { id: memberType.id } }), 1);
    assert.strictEqual(await PaymentMethod.count({ where: { id: paymentMethod.id } }), 1);
    console.log('Setup progress, readiness, isolation and legacy compatibility passed.');
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await sequelize.close();
    for (const file of [dbPath, `${dbPath}-journal`, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(tmpRoot);
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
