const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-validation-'));
const dbPath = path.join(tmpRoot, 'validation.sqlite');
process.env.DB_PATH = dbPath;
process.env.JWT_SECRET = 'isolated-onboarding-validation-secret';

const { sequelize, Studio, User, Salon, MemberType, PaymentMethod, Equipment } = require('../models');
const ensureStudiosTable = require('../ensureStudiosTable');
const ensureStudioOnboardingColumns = require('../ensureStudioOnboardingColumns');
const { buildAuthPayload, signAuthToken } = require('../utils/authToken');

async function withTimeout(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for concurrent transition')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function migrationTests() {
  const createTable = async (extra) => {
    await sequelize.query('DROP TABLE IF EXISTS Studios');
    await sequelize.query(`CREATE TABLE Studios (
      id INTEGER PRIMARY KEY, name TEXT, studioCode TEXT, subscriptionPlan TEXT,
      operationalStatus TEXT, ownerUserId INTEGER${extra}
    )`);
  };
  const rows = () => sequelize.query(
    'SELECT id, onboardingCompleted, onboardingStep, ownerUserId FROM Studios ORDER BY id',
    { type: sequelize.QueryTypes.SELECT }
  );
  const migrate = async () => {
    await ensureStudiosTable();
    await ensureStudioOnboardingColumns();
  };

  await createTable(', onboardingCompleted INTEGER, onboardingStep TEXT');
  await sequelize.query(`INSERT INTO Studios VALUES
    (1,'legacy','legacy','trial','active',NULL,NULL,NULL),
    (2,'completed','completed','trial','active',NULL,1,NULL),
    (3,'step-completed','step-completed','trial','active',NULL,NULL,'completed'),
    (4,'progress','progress','trial','active',NULL,0,'member_types'),
    (5,'done','done','trial','active',NULL,1,'completed'),
    (6,'step-progress','step-progress','trial','active',NULL,NULL,'payment_methods'),
    (7,'incomplete','incomplete','trial','active',NULL,0,NULL)`);
  await migrate();
  const expected = [
    { id: 1, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
    { id: 2, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
    { id: 3, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
    { id: 4, onboardingCompleted: 0, onboardingStep: 'member_types', ownerUserId: null },
    { id: 5, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
    { id: 6, onboardingCompleted: 0, onboardingStep: 'payment_methods', ownerUserId: null },
    { id: 7, onboardingCompleted: 0, onboardingStep: 'studio', ownerUserId: null },
  ];
  assert.deepStrictEqual(await rows(), expected);
  await migrate();
  assert.deepStrictEqual(await rows(), expected);

  await createTable(', onboardingStep TEXT');
  await sequelize.query("INSERT INTO Studios VALUES (1,'progress','progress','trial','active',NULL,'equipment'), (2,'done','done','trial','active',NULL,'completed')");
  await migrate();
  assert.deepStrictEqual(await rows(), [
    { id: 1, onboardingCompleted: 0, onboardingStep: 'equipment', ownerUserId: null },
    { id: 2, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
  ]);
  await migrate();
  assert.strictEqual((await rows())[0].onboardingStep, 'equipment');

  await createTable(', onboardingCompleted INTEGER');
  await sequelize.query("INSERT INTO Studios VALUES (1,'incomplete','incomplete','trial','active',NULL,0), (2,'done','done','trial','active',NULL,1)");
  await migrate();
  assert.deepStrictEqual(await rows(), [
    { id: 1, onboardingCompleted: 0, onboardingStep: 'studio', ownerUserId: null },
    { id: 2, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
  ]);

  await createTable('');
  await sequelize.query("INSERT INTO Studios VALUES (1,'legacy','legacy','trial','active',NULL), (2,'other','other','trial','active',NULL)");
  await migrate();
  assert.deepStrictEqual(await rows(), [
    { id: 1, onboardingCompleted: 1, onboardingStep: 'completed', ownerUserId: null },
    { id: 2, onboardingCompleted: 0, onboardingStep: 'studio', ownerUserId: null },
  ]);
  await migrate();
  assert.strictEqual((await rows())[0].onboardingStep, 'completed');
  await sequelize.query('DROP TABLE Studios');
  console.log('Legacy migration and repeatability passed.');
}

async function run() {
  let server;
  try {
    await migrationTests();
    await sequelize.sync();
    const app = express();
    app.use(express.json());
    app.use('/register', require('../routes/register'));
    app.use('/auth', require('../routes/auth'));
    app.use('/settings/studio/onboarding', require('../routes/settings/studio-onboarding'));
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
      studioName: 'Onboarding Test', country: 'TR', currency: 'TRY',
      timezone: 'Europe/Istanbul', adminUsername: 'owner', adminPassword: '12345',
    };
    const short = await expectStatus(400, 'POST', '/register', null, registration);
    assert.strictEqual(short.error, 'adminPassword must be at least 6 characters');
    assert.strictEqual(await Studio.count(), 0);
    assert.strictEqual(await User.count(), 0);
    const registered = await expectStatus(201, 'POST', '/register', null, {
      ...registration, adminPassword: '123456',
    });
    const owner = await User.findByPk(registered.user.id);
    assert.strictEqual(registered.studio.ownerUserId, owner.id);
    assert.strictEqual(await bcrypt.compare('123456', owner.password), true);
    assert.strictEqual(registered.studio.onboardingStep, 'studio');
    const other = await expectStatus(201, 'POST', '/register', null, {
      ...registration, studioName: 'Other Studio', adminPassword: '123456',
    });
    const studioId = registered.studio.id;
    const staffAdmin = await User.create({ username: 'admin', password: 'hash', role: 'admin', studioId });
    const instructor = await User.create({ username: 'instructor', password: 'hash', role: 'instructor', studioId, permissions: ['settings'] });
    const legacy = await Studio.create({ name: 'Legacy', studioCode: 'legacy', country: 'TR', currency: 'TRY', timezone: 'Europe/Istanbul' });
    const legacyAdmin = await User.create({ username: 'legacy', password: 'hash', role: 'admin', studioId: legacy.id });
    const token = (user) => signAuthToken(buildAuthPayload(user));
    const url = '/settings/studio/onboarding';
    const ownerToken = registered.token;
    const patch = (auth, step) => request('PATCH', url, auth, { onboardingStep: step });
    for (const actor of [token(staffAdmin), token(instructor), token(legacyAdmin)]) {
      await expectStatus(200, 'GET', url, actor);
      const denied = await expectStatus(403, 'PATCH', url, actor, { onboardingStep: 'salon' });
      assert.strictEqual(denied.error, 'STUDIO_OWNER_REQUIRED');
    }
    await expectStatus(401, 'GET', url);
    await expectStatus(401, 'PATCH', url, null, { onboardingStep: 'salon' });
    const forged = jwt.sign({ ...buildAuthPayload(owner), studioId: other.studio.id }, process.env.JWT_SECRET);
    await expectStatus(401, 'PATCH', url, forged, { onboardingStep: 'salon' });
    await expectStatus(400, 'PATCH', url, ownerToken, { onboardingStep: 'salon', studioId: other.studio.id });
    await expectStatus(400, 'PATCH', url, ownerToken, { onboardingStep: 'member_types' });
    await owner.update({ role: 'instructor' });
    await expectStatus(403, 'PATCH', url, ownerToken, { onboardingStep: 'salon' });
    await owner.update({ role: 'admin' });

    const salon = await Salon.create({ name: 'Main', type: 'Yoga', studioId });
    let firstRead, releaseRead, secondBegin;
    const firstReadReached = new Promise((resolve) => { firstRead = resolve; });
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    const secondBeginReached = new Promise((resolve) => { secondBegin = resolve; });
    const originalFindOne = Studio.findOne;
    const originalTransaction = sequelize.transaction;
    let held = false;
    let transactions = 0;
    Studio.findOne = async function (options) {
      const found = await originalFindOne.call(this, options);
      if (options.transaction && !held) {
        held = true;
        firstRead();
        await readGate;
      }
      return found;
    };
    sequelize.transaction = function (...args) {
      transactions += 1;
      if (transactions === 2) secondBegin();
      return originalTransaction.apply(this, args);
    };
    try {
      const first = patch(ownerToken, 'salon');
      await withTimeout(firstReadReached);
      const second = patch(ownerToken, 'member_types');
      await withTimeout(secondBeginReached);
      releaseRead();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      assert.strictEqual(firstResult.status, 200, JSON.stringify(firstResult));
      assert.strictEqual(secondResult.status, 200, JSON.stringify(secondResult));
      assert.strictEqual((await Studio.findByPk(studioId)).onboardingStep, 'member_types');
      await expectStatus(400, 'PATCH', url, ownerToken, { onboardingStep: 'salon' });
    } finally {
      releaseRead();
      Studio.findOne = originalFindOne;
      sequelize.transaction = originalTransaction;
    }
    console.log('Owner authorization, tenant isolation and concurrent forward transitions passed.');

    const blocked = await expectStatus(400, 'PATCH', url, ownerToken, { onboardingStep: 'payment_methods' });
    assert.strictEqual(blocked.missingRequirement, 'member_type_required');
    await MemberType.create({ name: 'Group', color: '#123456', studioId });
    const originalUpdate = Studio.update;
    try {
      Studio.update = async function (...args) {
        await originalUpdate.apply(this, args);
        throw new Error('injected failure after update');
      };
      await expectStatus(500, 'PATCH', url, ownerToken, { onboardingStep: 'payment_methods' });
    } finally {
      Studio.update = originalUpdate;
    }
    assert.strictEqual((await Studio.findByPk(studioId)).onboardingStep, 'member_types');
    try {
      Studio.update = async () => [0];
      await expectStatus(500, 'PATCH', url, ownerToken, { onboardingStep: 'payment_methods' });
    } finally {
      Studio.update = originalUpdate;
    }
    assert.strictEqual((await Studio.findByPk(studioId)).onboardingStep, 'member_types');

    await expectStatus(200, 'PATCH', url, ownerToken, { onboardingStep: 'payment_methods' });
    await PaymentMethod.create({ name: 'Cash', studioId });
    await expectStatus(200, 'PATCH', url, ownerToken, { onboardingStep: 'equipment' });
    await Equipment.create({ name: 'Mat', type: 'Mat', salonId: salon.id, studioId });
    await expectStatus(200, 'PATCH', url, ownerToken, { onboardingStep: 'users' });
    const complete = await expectStatus(200, 'PATCH', url, ownerToken, { onboardingStep: 'completed' });
    assert.strictEqual(complete.onboardingCompleted, true);
    await expectStatus(200, 'PATCH', url, ownerToken, { onboardingStep: 'completed' });
    await expectStatus(400, 'PATCH', url, ownerToken, { onboardingStep: 'users' });
    assert.strictEqual((await expectStatus(200, 'GET', url, other.token)).onboardingStep, 'studio');
    console.log('Registration, rollback, conditional update and full onboarding passed.');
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
