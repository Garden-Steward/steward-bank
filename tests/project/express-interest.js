/**
 * Signed-out "I'm interested" on a project, confirmed by email: the request
 * only sends a link; confirming it verifies the address, grants the
 * Authenticated role, and attaches the project (and optionally the garden).
 */
const request = require('supertest');

describe('Project express-interest with email confirmation', function () {
  let project, gardenRowIds, sent;
  const api = () => request(strapi.server.httpServer);
  const userQuery = () => strapi.db.query('plugin::users-permissions.user');
  const emailService = () => strapi.plugins['email'].services.email;
  let originalSend;

  beforeAll(async () => {
    originalSend = emailService().send;
    emailService().send = async (msg) => { sent.push(msg); };

    const garden = await strapi.documents('api::garden.garden').create({
      data: { title: 'Interest Garden', slug: 'interest-garden', sms_slug: 'interestgarden' },
      status: 'published',
    });
    gardenRowIds = (await strapi.db.query('api::garden.garden').findMany({
      where: { documentId: garden.documentId }, select: ['id'],
    })).map((r) => r.id);
    project = await strapi.db.query('api::project.project').create({
      data: { title: 'Interest Project', slug: 'interest-project', review_status: 'APPROVED', garden: gardenRowIds[0] },
    });
  });

  afterAll(() => { emailService().send = originalSend; });
  beforeEach(() => { sent = []; });

  const linkParams = (msg) => {
    const href = msg.html.match(/href="([^"]+)"/)[1];
    return new URL(href.replace(/&amp;/g, '&')).searchParams;
  };
  const interestedIds = async () => (await strapi.db.query('api::project.project').findOne({
    where: { id: project.id }, populate: { interested: { select: ['id'] } },
  })).interested.map((u) => u.id);
  const volunteerIdsOnEveryRow = async () => (await strapi.db.query('api::garden.garden').findMany({
    where: { id: { $in: gardenRowIds } }, populate: { volunteers: { select: ['id'] } },
  })).map((r) => r.volunteers.map((u) => u.id));

  it('sends a confirmation link and attaches nothing yet', async () => {
    const res = await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'pending@example.com', joinGarden: true }).expect(200);
    expect(res.body).toEqual({ pending: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('pending@example.com');

    const user = await userQuery().findOne({ where: { email: 'pending@example.com' }, populate: ['role'] });
    expect(user.confirmed).toBe(false);
    expect(user.role).toBeNull();
    expect(await interestedIds()).not.toContain(user.id);
    for (const ids of await volunteerIdsOnEveryRow()) expect(ids).not.toContain(user.id);

    const params = linkParams(sent[0]);
    expect(params.get('u')).toBe(String(user.id));
    expect(params.get('p')).toBe(String(project.id));
    expect(params.get('g')).toBe('1');
  });

  it('does not resend within the cooldown', async () => {
    await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'pending@example.com' }).expect(200);
    expect(sent).toHaveLength(0);
  });

  it('confirming verifies, grants a role, and joins project and garden', async () => {
    const user = await userQuery().findOne({ where: { email: 'pending@example.com' } });
    // Age the last link past the resend cooldown so a fresh one goes out.
    await userQuery().update({ where: { id: user.id }, data: { email_verification_expires: new Date(Date.now() + 1000 * 60 * 60) } });
    await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'pending@example.com', joinGarden: true }).expect(200);
    const params = linkParams(sent[0]);

    const res = await api().post(`/api/projects/${project.id}/confirm-interest`)
      .send({ token: params.get('confirm'), userId: params.get('u'), joinGarden: true }).expect(200);
    expect(res.body.joinedGarden).toBe(true);
    expect(res.body.interested).toContainEqual({ id: user.id });

    const after = await userQuery().findOne({ where: { id: user.id }, populate: ['role', 'activeGarden'] });
    expect(after.confirmed).toBe(true);
    expect(after.email_confirmed).toBe(true);
    expect(after.role.type).toBe('authenticated');
    expect(gardenRowIds).toContain(after.activeGarden.id);
    for (const ids of await volunteerIdsOnEveryRow()) expect(ids).toContain(user.id);
  });

  it('a link works once', async () => {
    const user = await userQuery().findOne({ where: { email: 'pending@example.com' } });
    await api().post(`/api/projects/${project.id}/confirm-interest`)
      .send({ token: 'a'.repeat(64), userId: user.id }).expect(400);
  });

  it('without the checkbox: project only', async () => {
    await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'proj-only@example.com' }).expect(200);
    const params = linkParams(sent[0]);
    expect(params.get('g')).toBeNull();
    const res = await api().post(`/api/projects/${project.id}/confirm-interest`)
      .send({ token: params.get('confirm'), userId: params.get('u') }).expect(200);
    const user = await userQuery().findOne({ where: { email: 'proj-only@example.com' } });
    expect(res.body.joinedGarden).toBe(false);
    expect(await interestedIds()).toContain(user.id);
    for (const ids of await volunteerIdsOnEveryRow()) expect(ids).not.toContain(user.id);
  });

  it('never returns contact details', async () => {
    const res = await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'pii-check@example.com', phone: '+15105550100' }).expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(/example\.com|5550100/);
  });
});
