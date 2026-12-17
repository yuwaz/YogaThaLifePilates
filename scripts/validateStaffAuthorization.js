const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcrypt');
const express = require('express');
const jwt = require('jsonwebtoken');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-auth-validation-'));
const dbPath = path.join(tmpRoot, 'validation.sqlite');
process.env.DB_PATH = dbPath;
process.env.JWT_SECRET = 'isolated-staff-authorization-validation-secret';

const { sequelize, Studio, User } = require('../models');
const { buildAuthPayload, signAuthToken } = require('../utils/authToken');
const {
  authenticateToken, authorizeRoles, authorizePagePermission, authorizeInstructorSalon,
} = require('../middleware/auth');

async function run() {
  let server;
  try {
    await sequelize.sync();
    const makeStudio = (studioCode) => Studio.create({
      name: studioCode, studioCode, country: 'TR', currency: 'TRY',
      timezone: 'Europe/Istanbul', subscriptionStatus: 'active', subscriptionPlan: 'trial',
    });
    const studio = await makeStudio('auth-a');
    const otherStudio = await makeStudio('auth-b');
    const legacyStudio = await makeStudio('auth-legacy');
    const hash = await bcrypt.hash('password123', 4);
    const makeUser = (name, role, studioId, permissions = [], assignedSalonIds = []) => User.create({
      username: name, password: hash, role, studioId, permissions, assignedSalonIds,
    });
    const owner = await makeUser('owner', 'admin', studio.id);
    const otherOwner = await makeUser('other-owner', 'admin', otherStudio.id);
    const admin = await makeUser('staff-admin', 'admin', studio.id);
    const instructor = await makeUser('instructor', 'instructor', studio.id, ['settings', 'members'], [1]);
    const target = await makeUser('target', 'instructor', studio.id, [], []);
    const legacyAdmin = await makeUser('legacy-admin', 'admin', legacyStudio.id);
    await studio.update({ ownerUserId: owner.id });
    await otherStudio.update({ ownerUserId: otherOwner.id });

    const token = (user) => signAuthToken(buildAuthPayload(user));
    const ownerToken = token(owner);
    const adminToken = token(admin);
    const instructorToken = token(instructor);
    const targetToken = token(target);
    const legacyToken = token(legacyAdmin);
    const app = express();
    app.use(express.json());
    app.use('/auth', require('../routes/auth'));
    app.use('/settings/users', require('../routes/settings/users'));
    app.use('/settings/payments', require('../routes/settings/payments'));
    app.use('/settings/subscription', require('../routes/settings/subscription'));
    app.use('/subscription', require('../routes/subscription'));
    app.get('/test/me', authenticateToken, (req, res) => res.json(req.user));
    app.get('/test/admin', authenticateToken, authorizeRoles(['admin']), (req, res) => res.sendStatus(200));
    app.get('/test/members', authenticateToken, authorizePagePermission('members'), (req, res) => res.sendStatus(200));
    app.post('/test/salon', authenticateToken, authorizeInstructorSalon(), (req, res) => res.sendStatus(200));
    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    async function request(method, url, bearer, body) {
      const response = await fetch(base + url, {
        method,
        headers: {
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: response.status, data };
    }
    const expectStatus = async (expected, ...args) => {
      const response = await request(...args);
      assert.strictEqual(response.status, expected, `${args[0]} ${args[1]}: ${JSON.stringify(response.data)}`);
      return response;
    };
    const users = '/settings/users';

    const ownerMe = await expectStatus(200, 'GET', '/auth/me', ownerToken);
    assert.deepStrictEqual(Object.keys(ownerMe.data).sort(), [
      'assignedSalonIds', 'id', 'isStudioOwner', 'permissions', 'role', 'studioId', 'username',
    ]);
    assert.strictEqual(ownerMe.data.isStudioOwner, true);
    for (const actor of [adminToken, instructorToken, legacyToken]) {
      assert.strictEqual((await expectStatus(200, 'GET', '/auth/me', actor)).data.isStudioOwner, false);
    }
    assert.strictEqual((await expectStatus(200, 'GET', '/auth/me', token(otherOwner))).data.isStudioOwner, true);
    await expectStatus(401, 'GET', '/auth/me');

    for (const [url, actor] of [[users, adminToken], [`${users}/instructors`, instructorToken]]) {
      const list = (await expectStatus(200, 'GET', url, actor)).data;
      assert.strictEqual(list.find((row) => row.id === owner.id).isStudioOwner, true);
      assert.strictEqual(list.find((row) => row.id === admin.id).isStudioOwner, false);
      assert.strictEqual(list.find((row) => row.id === instructor.id).isStudioOwner, false);
      assert(!list.some((row) => row.id === otherOwner.id));
      assert(list.every((row) => typeof row.isStudioOwner === 'boolean' && !('password' in row)));
      if (url.endsWith('/instructors')) {
        assert.deepStrictEqual(Object.keys(list[0]).sort(), [
          'assignedSalonIds', 'groupSessionFee', 'id', 'individualSessionFee',
          'isStudioOwner', 'permissions', 'role', 'username',
        ]);
      }
    }
    for (const url of [users, `${users}/instructors`]) {
      const list = (await expectStatus(200, 'GET', url, token(otherOwner))).data;
      assert.strictEqual(list.find((row) => row.id === otherOwner.id).isStudioOwner, true);
      assert(!list.some((row) => row.id === owner.id));
    }
    for (const url of [users, `${users}/instructors`]) {
      const list = (await expectStatus(200, 'GET', url, legacyToken)).data;
      assert(list.every((row) => row.isStudioOwner === false));
    }
    await legacyStudio.update({ ownerUserId: otherOwner.id });
    assert.strictEqual((await expectStatus(200, 'GET', '/auth/me', legacyToken)).data.isStudioOwner, false);
    for (const url of [users, `${users}/instructors`]) {
      const list = (await expectStatus(200, 'GET', url, legacyToken)).data;
      assert(list.every((row) => row.isStudioOwner === false));
    }
    await legacyStudio.update({ ownerUserId: null });
    await studio.update({ ownerUserId: instructor.id });
    assert.strictEqual((await expectStatus(200, 'GET', '/auth/me', instructorToken)).data.isStudioOwner, false);
    for (const url of [users, `${users}/instructors`]) {
      const list = (await expectStatus(200, 'GET', url, ownerToken)).data;
      assert(list.every((row) => row.isStudioOwner === false));
    }
    await studio.update({ ownerUserId: admin.id });
    assert.strictEqual((await expectStatus(200, 'GET', '/auth/me', adminToken)).data.isStudioOwner, true);
    assert.strictEqual((await expectStatus(200, 'GET', '/auth/me', ownerToken)).data.isStudioOwner, false);
    const changedList = (await expectStatus(200, 'GET', users, ownerToken)).data;
    assert.strictEqual(changedList.find((row) => row.id === admin.id).isStudioOwner, true);
    assert.strictEqual(changedList.find((row) => row.id === owner.id).isStudioOwner, false);
    await studio.update({ ownerUserId: owner.id });

    const login = await expectStatus(200, 'POST', '/auth/login', null, {
      username: 'owner', password: 'password123', studioCode: 'auth-a',
    });
    assert.strictEqual(login.data.role, 'admin');
    const legacyLogin = await expectStatus(200, 'POST', '/auth/login', null, {
      username: 'owner', password: 'password123',
    });
    assert.strictEqual(legacyLogin.data.studioId, studio.id);
    await expectStatus(401, 'POST', '/auth/login', null, {
      username: 'owner', password: 'password123', studioCode: 'auth-b',
    });
    await makeUser('owner', 'instructor', otherStudio.id);
    await expectStatus(401, 'POST', '/auth/login', null, {
      username: 'owner', password: 'password123',
    });
    await expectStatus(200, 'POST', '/auth/login', null, {
      username: 'owner', password: 'password123', studioCode: 'auth-a',
    });
    await expectStatus(404, 'PUT', '/settings/payments/999999', adminToken, {});
    await expectStatus(403, 'PUT', '/settings/payments/999999', instructorToken, {});
    for (const actor of [adminToken, instructorToken, legacyToken]) {
      await expectStatus(403, 'POST', users, actor, { username: 'forbidden-admin', password: 'password123', role: 'admin' });
    }
    const created = await expectStatus(201, 'POST', users, ownerToken, {
      username: 'created-admin', password: 'password123', role: 'admin',
    });
    const newAdminId = created.data.id;
    const createdInstructor = await expectStatus(201, 'POST', users, instructorToken, {
      username: 'created-instructor', password: 'password123', role: 'instructor',
      assignedSalonIds: [], permissions: [],
    });
    assert.strictEqual(createdInstructor.data.role, 'instructor');
    for (const actor of [adminToken, instructorToken]) {
      await expectStatus(403, 'PUT', `${users}/${target.id}`, actor, { role: 'admin' });
      await expectStatus(403, 'PUT', `${users}/${newAdminId}`, actor, { role: 'instructor' });
      await expectStatus(403, 'DELETE', `${users}/${newAdminId}`, actor);
      await expectStatus(403, 'PUT', `${users}/${owner.id}`, actor, { username: 'takeover', newPassword: 'newpassword123' });
    }
    await expectStatus(403, 'PATCH', `${users}/${owner.id}/fees`, adminToken, {
      groupSessionFee: 1, individualSessionFee: 2,
    });
    assert.strictEqual((await User.findByPk(owner.id)).username, 'owner');
    assert(await bcrypt.compare('password123', (await User.findByPk(owner.id)).password));
    await expectStatus(200, 'PATCH', `${users}/${owner.id}/fees`, ownerToken, {
      groupSessionFee: 1, individualSessionFee: 2,
    });
    await expectStatus(200, 'PATCH', `${users}/${admin.id}/fees`, adminToken, {
      groupSessionFee: 3, individualSessionFee: 4,
    });
    await expectStatus(200, 'PUT', `${users}/${newAdminId}`, adminToken, { username: 'renamed-admin' });
    await expectStatus(400, 'PUT', `${users}/${owner.id}`, ownerToken, { role: 'instructor' });
    await expectStatus(400, 'DELETE', `${users}/${owner.id}`, ownerToken);
    await expectStatus(404, 'PUT', `${users}/${otherOwner.id}`, ownerToken, { username: 'cross-studio' });
    await expectStatus(404, 'PATCH', `${users}/${otherOwner.id}/fees`, ownerToken, {
      groupSessionFee: 1, individualSessionFee: 2,
    });

    await expectStatus(200, 'PUT', `${users}/${target.id}`, ownerToken, { role: 'admin' });
    await expectStatus(200, 'GET', '/test/admin', targetToken);
    await expectStatus(200, 'PUT', `${users}/${target.id}`, ownerToken, { role: 'instructor' });
    await expectStatus(403, 'GET', '/test/admin', targetToken);
    await expectStatus(200, 'PUT', `${users}/${admin.id}`, ownerToken, { role: 'instructor' });
    await expectStatus(403, 'GET', '/test/admin', adminToken);
    await expectStatus(403, 'PUT', '/settings/payments/999999', adminToken, {});
    await expectStatus(200, 'PUT', `${users}/${admin.id}`, ownerToken, { role: 'admin' });
    await expectStatus(200, 'GET', '/test/admin', adminToken);
    await expectStatus(404, 'PUT', '/settings/payments/999999', adminToken, {});
    await expectStatus(200, 'PUT', `${users}/${newAdminId}`, ownerToken, { role: 'instructor' });
    await expectStatus(204, 'DELETE', `${users}/${newAdminId}`, ownerToken);

    await expectStatus(200, 'GET', '/test/members', instructorToken);
    await expectStatus(200, 'POST', '/test/salon', instructorToken, { salonId: 1 });
    await instructor.update({ permissions: ['settings'], assignedSalonIds: [2] });
    await expectStatus(403, 'GET', '/test/members', instructorToken);
    await expectStatus(403, 'POST', '/test/salon', instructorToken, { salonId: 1 });
    await expectStatus(200, 'POST', '/test/salon', instructorToken, { salonId: 2 });
    const current = await expectStatus(200, 'GET', '/test/me', instructorToken);
    assert.deepStrictEqual(current.data.permissions, ['settings']);
    assert.deepStrictEqual(current.data.assignedSalonIds, [2]);
    await expectStatus(200, 'GET', '/auth/me', instructorToken);
    await instructor.update({ studioId: otherStudio.id });
    await expectStatus(401, 'GET', '/test/me', instructorToken);
    await instructor.update({ studioId: studio.id });
    await sequelize.query("UPDATE Users SET role = 'invalid' WHERE id = :id", { replacements: { id: instructor.id } });
    await expectStatus(401, 'GET', '/test/me', instructorToken);
    await expectStatus(401, 'POST', '/auth/login', null, {
      username: 'instructor', password: 'password123', studioCode: 'auth-a',
    });
    await sequelize.query("UPDATE Users SET role = 'instructor' WHERE id = :id", { replacements: { id: instructor.id } });
    await target.destroy();
    await expectStatus(401, 'GET', '/test/me', targetToken);

    for (const studioId of [undefined, null, 0, '1', -1]) {
      const claims = { id: owner.id, role: 'admin' };
      if (studioId !== undefined) claims.studioId = studioId;
      const invalid = jwt.sign(claims, process.env.JWT_SECRET);
      await expectStatus(403, 'GET', '/test/me', invalid);
    }
    const wrongStudio = jwt.sign({ id: owner.id, studioId: otherStudio.id }, process.env.JWT_SECRET);
    await expectStatus(401, 'GET', '/test/me', wrongStudio);
    for (const studioId of [undefined, null, true, [1], '', 0]) {
      assert.throws(() => buildAuthPayload({ id: owner.id, role: 'admin', studioId }), /studioId/);
    }

    const mutations = [
      '/subscription/apple/purchase-intent', '/subscription/google-play/purchase-intent',
      '/subscription/apple/verify-purchase', '/subscription/google-play/verify-purchase',
      '/subscription/apple/restore', '/subscription/google-play/restore',
    ];
    for (const actor of [adminToken, instructorToken, legacyToken]) {
      await expectStatus(403, 'PATCH', '/settings/subscription', actor, { subscriptionPlan: 'basic' });
      for (const url of mutations) await expectStatus(403, 'POST', url, actor, {});
    }
    await expectStatus(200, 'GET', '/settings/subscription', adminToken);
    await expectStatus(200, 'PATCH', '/settings/subscription', ownerToken, { subscriptionPlan: 'basic' });
    assert.strictEqual((await studio.reload()).subscriptionPlan, 'basic');
    for (const url of mutations) await expectStatus(400, 'POST', url, ownerToken, {});
    await expectStatus(403, 'PUT', `${users}/${legacyAdmin.id}`, legacyToken, { newPassword: 'newpassword123' });
    await expectStatus(403, 'PATCH', `${users}/${legacyAdmin.id}/fees`, legacyToken, {
      groupSessionFee: 1, individualSessionFee: 2,
    });
    await legacyStudio.update({ ownerUserId: otherOwner.id });
    await expectStatus(403, 'PATCH', '/settings/subscription', legacyToken, { subscriptionPlan: 'basic' });
    await expectStatus(403, 'POST', users, legacyToken, { username: 'no-owner', password: 'password123', role: 'admin' });
    await expectStatus(403, 'PUT', `${users}/${legacyAdmin.id}`, legacyToken, { username: 'takeover' });
    await studio.update({ ownerUserId: instructor.id });
    await expectStatus(403, 'PATCH', `${users}/instructors/${instructor.id}/password`, adminToken, {
      newPassword: 'newpassword123',
    });
    await expectStatus(403, 'PUT', `${users}/${admin.id}`, adminToken, { username: 'takeover' });
    await studio.update({ ownerUserId: owner.id });

    const originalFindOne = User.findOne;
    try {
      User.findOne = async () => { throw new Error('injected authentication failure'); };
      await expectStatus(503, 'GET', '/test/me', ownerToken);
    } finally {
      User.findOne = originalFindOne;
    }
    const originalFindByPk = Studio.findByPk;
    try {
      Studio.findByPk = async () => { throw new Error('injected owner verification failure'); };
      await expectStatus(500, 'GET', '/auth/me', ownerToken);
      await expectStatus(503, 'PATCH', '/settings/subscription', ownerToken, {});
      const controller = require('../controllers/userController');
      for (const action of [controller.getUsers, controller.getInstructors]) {
        const response = {
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; },
        };
        await action({ user: owner }, response);
        assert.strictEqual(response.statusCode, 500);
        assert.strictEqual(response.body.error, 'Server error');
      }
      for (const action of [controller.updateUser, controller.deleteUser]) {
        const response = {
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; },
        };
        await action({ user: owner, params: { id: admin.id }, body: {} }, response);
        assert.strictEqual(response.statusCode, 503);
        assert.strictEqual(response.body.error, 'AUTHORIZATION_UNAVAILABLE');
      }
    } finally {
      Studio.findByPk = originalFindByPk;
    }
    console.log('Staff authorization regressions passed.');
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await sequelize.close();
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(tmpRoot);
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
