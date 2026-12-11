/**
 * Plants attached to an event: the editor saves them through the core REST
 * update (`plants: { set: [documentId] }`), and GET /volunteer-days/by-id/:id
 * returns the published ones for the event page.
 *
 * Shares the global `strapi` booted once for the whole tests/app.test.js suite.
 */

const request = require('supertest');

const EVENT_UID = 'api::volunteer-day.volunteer-day';
const PLANT_UID = 'api::plant.plant';

describe('Event plants', function () {
  const { grantPrivileges } = require('../helpers/strapi');
  let jwt;
  let event;
  let sunchoke;
  let draftPlant;

  const http = () => request(strapi.server.httpServer);
  const getEvent = (id) => http().get(`/api/volunteer-days/by-id/${id}`);
  const savePlants = (documentIds) => http()
    .put(`/api/volunteer-days/${event.documentId}`)
    .set('Authorization', `Bearer ${jwt}`)
    .send({ data: { plants: { set: documentIds } } });

  beforeAll(async () => {
    const role = await strapi.db.query('plugin::users-permissions.role').findOne({ where: { type: 'authenticated' } });
    // Only the event update is granted here. Plant read for signed-in roles
    // must come from bootstrap, or the sanitizer drops the relation.
    await grantPrivileges(role.id, EVENT_UID, ['update']);
    const user = await strapi.db.query('plugin::users-permissions.user').create({
      data: { username: 'plants-editor', email: 'plants-editor@example.com', provider: 'local', confirmed: true, role: role.id },
    });
    jwt = strapi.plugins['users-permissions'].services.jwt.issue({ id: user.id });

    sunchoke = await strapi.documents(PLANT_UID).create({
      data: { title: 'Sunchoke', latin: 'Helianthus tuberosus', slug: 'sunchoke-test', type: 'perennial' },
      status: 'published',
    });
    draftPlant = await strapi.documents(PLANT_UID).create({
      data: { title: 'Unfinished Plant', slug: 'unfinished-plant-test' },
    });
    event = await strapi.documents(EVENT_UID).create({
      data: { title: 'Sunchoke Harvest', startDatetime: '2026-12-13T18:00:00.000Z', canceled: false, disabled: false },
      status: 'published',
    });
  });

  const publishedEventId = async () => (await strapi.db.query(EVENT_UID).findOne({
    where: { documentId: event.documentId, publishedAt: { $notNull: true } },
  })).id;

  it('returns an empty plants list when none are attached', async () => {
    const { data } = (await getEvent(event.documentId).expect(200)).body;
    expect(data.plants).toEqual([]);
  });

  it('saves plants from the editor and serves them on the event page', async () => {
    await savePlants([sunchoke.documentId]).expect(200);
    const { data } = (await getEvent(await publishedEventId()).expect(200)).body;
    expect(data.plants).toHaveLength(1);
    const [p] = data.plants;
    expect(p).toMatchObject({ title: 'Sunchoke', latin: 'Helianthus tuberosus', slug: 'sunchoke-test', type: 'perennial' });
    // Only the card fields, not the whole plant record
    expect(p.description).toBeUndefined();
    expect(p.magic).toBeUndefined();
  });

  it('leaves draft-only plants off the public page', async () => {
    await savePlants([sunchoke.documentId, draftPlant.documentId]).expect(200);
    const { data } = (await getEvent(event.documentId).expect(200)).body;
    expect(data.plants.map((p) => p.title)).toEqual(['Sunchoke']);
  });

  it('clears plants with an empty set', async () => {
    await savePlants([]).expect(200);
    const { data } = (await getEvent(event.documentId).expect(200)).body;
    expect(data.plants).toEqual([]);
  });
});
