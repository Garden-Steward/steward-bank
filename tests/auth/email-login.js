'use strict';
/**
 * Email login code: same machinery as the SMS code, sent by email. The code
 * proves the address, so it also signs in (and verifies) accounts that were
 * created unconfirmed by the signed-out "I'm interested" form.
 */
const request = require('supertest');

const USER_UID = 'plugin::users-permissions.user';
let seq = 0;

describe('email-login', () => {
  const api = () => request(strapi.server.httpServer);
  const emailService = () => strapi.plugins['email'].services.email;
  let originalSend, sent;

  beforeAll(() => {
    originalSend = emailService().send;
    emailService().send = async (msg) => { sent.push(msg); };
  });
  afterAll(() => { emailService().send = originalSend; });
  beforeEach(() => { sent = []; });

  const makeUser = (extra = {}) => {
    seq += 1;
    return strapi.db.query(USER_UID).create({ data: {
      username: `emaillogin_${seq}`, email: `Email.Login${seq}@Example.com`, provider: 'local', ...extra,
    } });
  };
  const flush = () => new Promise((r) => setImmediate(r));
  const codeFrom = (msg) => msg.html.match(/>(\d{6})</)[1];

  it('emails a code (case-insensitive) and signs in an unconfirmed, role-less account', async () => {
    const user = await makeUser({ confirmed: false });
    await api().post('/api/auth/email-login/request').send({ email: ` email.login${seq}@example.com ` }).expect(200);
    await flush();
    expect(sent).toHaveLength(1);
    const code = codeFrom(sent[0]);

    const res = await api().post('/api/auth/email-login/verify')
      .send({ email: `email.login${seq}@example.com`, code }).expect(200);
    expect(res.body.jwt).toBeTruthy();
    expect(res.body.user.id).toBe(user.id);

    const after = await strapi.db.query(USER_UID).findOne({ where: { id: user.id }, populate: ['role'] });
    expect(after.role.type).toBe('authenticated');
    expect(after.confirmed).toBe(true);
    expect(after.email_confirmed).toBe(true);
  });

  it('a code works once and a wrong code fails', async () => {
    await makeUser({ confirmed: true });
    const email = `email.login${seq}@example.com`;
    await api().post('/api/auth/email-login/request').send({ email }).expect(200);
    await flush();
    const code = codeFrom(sent[0]);
    const wrong = String((Number(code) + 1) % 1000000).padStart(6, '0');
    await api().post('/api/auth/email-login/verify').send({ email, code: wrong }).expect(400);
    await api().post('/api/auth/email-login/verify').send({ email, code }).expect(200);
    await api().post('/api/auth/email-login/verify').send({ email, code }).expect(400);
  });

  it('same answer for unknown, placeholder and blocked emails, and nothing is sent', async () => {
    await makeUser({ blocked: true });
    for (const email of ['nobody-here@example.com', 'test@test.com', `email.login${seq}@example.com`]) {
      const res = await api().post('/api/auth/email-login/request').send({ email }).expect(200);
      expect(res.body.ok).toBe(true);
    }
    await flush();
    expect(sent).toHaveLength(0);
  });

  it('rejects a malformed email', async () => {
    await api().post('/api/auth/email-login/request').send({ email: 'not-an-email' }).expect(400);
  });

  it('throttles a second request within a minute', async () => {
    await makeUser();
    const email = `email.login${seq}@example.com`;
    await api().post('/api/auth/email-login/request').send({ email }).expect(200);
    await api().post('/api/auth/email-login/request').send({ email }).expect(200);
    await flush();
    expect(sent).toHaveLength(1);
  });
});
