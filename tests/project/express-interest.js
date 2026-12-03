/**
 * Signed-out "I'm interested" on a project: soft-creates the user, adds them
 * to the project's interested list, and with joinGarden also adds them to the
 * project's garden.
 */
const request = require('supertest');

describe('Project express-interest', function () {
  let project, gardenRowIds;
  const api = () => request(strapi.server.httpServer);
  const userQuery = () => strapi.db.query('plugin::users-permissions.user');

  beforeAll(async () => {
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

  const volunteerIdsOnEveryRow = async () => {
    const rows = await strapi.db.query('api::garden.garden').findMany({
      where: { id: { $in: gardenRowIds } }, populate: { volunteers: { select: ['id'] } },
    });
    return rows.map((r) => r.volunteers.map((u) => u.id));
  };

  it('without the checkbox: interested in the project only', async () => {
    const res = await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'proj-only@example.com' }).expect(200);
    const user = await userQuery().findOne({ where: { email: 'proj-only@example.com' } });
    expect(res.body.interested).toEqual([{ id: user.id }]);
    expect(res.body.joinedGarden).toBe(false);
    for (const ids of await volunteerIdsOnEveryRow()) expect(ids).not.toContain(user.id);
  });

  it('with joinGarden: joins the garden on every row and sets the active garden', async () => {
    const res = await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'garden-too@example.com', joinGarden: true }).expect(200);
    const user = await userQuery().findOne({ where: { email: 'garden-too@example.com' }, populate: ['activeGarden'] });
    expect(res.body.joinedGarden).toBe(true);
    expect(res.body.count).toBe(2);
    for (const ids of await volunteerIdsOnEveryRow()) expect(ids).toContain(user.id);
    expect(gardenRowIds).toContain(user.activeGarden.id);
  });

  it('repeating it changes nothing', async () => {
    const res = await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'garden-too@example.com', joinGarden: true }).expect(200);
    expect(res.body.alreadyInterested).toBe(true);
    expect(res.body.joinedGarden).toBe(false);
    expect(res.body.count).toBe(2);
  });

  it('returns ids only, never contact details', async () => {
    const res = await api().post(`/api/projects/${project.id}/express-interest`)
      .send({ email: 'pii-check@example.com', phone: '+15105550100' }).expect(200);
    expect(JSON.stringify(res.body)).not.toMatch(/example\.com|5550100/);
  });
});
