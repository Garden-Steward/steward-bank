'use strict';
const eventHelper = require('../services/helper');
const { normalizePhoneNumber } = require('../../../utils/phone');
/**
 * volunteer-day controller
 */

const { createCoreController } = require('@strapi/strapi').factories;
const VdayHelper = require('./VdayHelper');
const { ensureDraft } = require('../../../utils/documents');

// Resolve a volunteer day for the SMS endpoints by documentId (preferred) or
// numeric id. Every REST save re-publishes the document, which deletes the
// published row and inserts a new one, so a numeric id held by an open editor
// goes stale after the first save — documentId is the stable key.
const findSmsDay = (strapi, idOrDocumentId) => {
  const where = /^[0-9]+$/.test(String(idOrDocumentId))
    ? { id: idOrDocumentId }
    : { documentId: idOrDocumentId, publishedAt: { $notNull: true } };
  return strapi.db.query('api::volunteer-day.volunteer-day').findOne({
    where,
    populate: ['garden', 'garden.volunteers']
  });
};


// User fields safe to expose on the public by-id route.
const PUBLIC_USER_FIELDS = ['id', 'documentId', 'username', 'firstName', 'lastName', 'color'];

// Projects an event can be linked to / shown with: pending pitches, active
// projects, and finished ones kept for the record.
const LINKABLE_PROJECT_STATUSES = ['CREATED', 'APPROVED', 'COMPLETED'];

// Organization fields safe to expose on the public by-id route (no venmo
// handle, no garden list).
const PUBLIC_ORG_FIELDS = ['id', 'documentId', 'title', 'url', 'description'];

// Plant fields the event page shows: a card linking to /plants/:slug.
const EVENT_PLANT_FIELDS = ['id', 'documentId', 'title', 'latin', 'slug', 'type'];

// Nested populate for an events.brief component.
const BRIEF_POPULATE = { agenda: true, bring_items: true };

// Tasks that were dropped rather than done don't belong on the event page.
const HIDDEN_TASK_STATUSES = ['ABANDONED', 'SKIPPED'];

module.exports = createCoreController('api::volunteer-day.volunteer-day', ({strapi}) => ({

    // Fetch a single event by NUMERIC id. v5's core findOne keys on documentId,
    // but numeric /d/:id links are sent in SMS messages, so the frontend still
    // resolves events by numeric id through here.
    getById: async (ctx) => {
      const { id } = ctx.params;
      // Numeric ids (SMS links) or a documentId. Saving re-creates the
      // published row, so its numeric id changes on every edit; editors use
      // the documentId, which never does. A documentId resolves to the
      // published row when there is one, else the draft.
      const isNumeric = /^[0-9]+$/.test(String(id));
      let where = { id };
      if (!isNumeric) {
        if (!/^[a-z0-9]{10,40}$/i.test(String(id))) return ctx.badRequest('Invalid volunteer day id');
        const rows = await strapi.db.query('api::volunteer-day.volunteer-day').findMany({
          where: { documentId: String(id) },
          select: ['id', 'publishedAt'],
        });
        const row = rows.find((r) => r.publishedAt) || rows[0];
        if (!row) return ctx.notFound('Volunteer day not found');
        where = { id: row.id };
      }
      // This route is public and db.query skips the REST sanitizer, so user
      // relations must be narrowed by hand — never return password hashes,
      // reset tokens, phone numbers or emails from here.
      const entry = await strapi.db.query('api::volunteer-day.volunteer-day').findOne({
        where,
        populate: {
          recurring_template: { populate: { brief: { populate: BRIEF_POPULATE } } },
          brief: { populate: BRIEF_POPULATE },
          planting: true,
          // Plants being worked with this day. Published plants only, so a
          // draft plant record never leaks onto a public event page.
          plants: {
            select: EVENT_PLANT_FIELDS,
            where: { publishedAt: { $notNull: true } },
            orderBy: { title: 'asc' },
            populate: { clipart: true, images: true },
          },
          organization: { select: PUBLIC_ORG_FIELDS },
          confirmed: { select: PUBLIC_USER_FIELDS },
          hero_image: true,
          featured_gallery: true,
          garden: {
            populate: {
              managers: { select: PUBLIC_USER_FIELDS },
              hero_image: true,
              visit_info: true,
              organization: { select: PUBLIC_ORG_FIELDS },
            },
          },
          // Only projects that are visible publicly or still in play; rejected
          // and archived pitches stay off the event page.
          projects: {
            select: [
              'id', 'documentId', 'title', 'slug', 'short_description',
              'category', 'review_status', 'date_start', 'date_end',
            ],
            where: {
              publishedAt: { $notNull: true },
              review_status: { $in: LINKABLE_PROJECT_STATUSES },
            },
            populate: {
              hero_image: true,
              garden: { select: ['id', 'documentId', 'title', 'slug'] },
            },
          },
        },
      });
      if (!entry) {
        return ctx.notFound('Volunteer day not found');
      }

      // Everything the event page needs beyond the row itself. Computed here
      // rather than stored so template and garden edits show up immediately.
      const briefSvc = strapi.service('api::volunteer-day.event-brief');
      const sheetSvc = strapi.service('api::volunteer-day.day-sheet');

      const { brief, source } = briefSvc.resolveBrief({
        eventBrief: entry.brief,
        templateBrief: entry.recurring_template?.brief,
        type: entry.type,
      });
      entry.resolved_brief = brief;
      entry.brief_source = source;

      if (entry.garden) {
        entry.garden.visit_info = briefSvc.cleanVisitInfo(entry.garden.visit_info);
      }

      // Tasks scheduled for this event, deduped across draft/published rows
      // the same way the day sheet does. Dropped/skipped work stays off.
      const tasks = sheetSvc.sortTasks(await sheetSvc.loadTasks(entry));
      entry.event_tasks = tasks
        .filter((t) => !HIDDEN_TASK_STATUSES.includes(t.task_status))
        .map((t) => ({
          id: t.id,
          documentId: t.documentId,
          title: t.title,
          overview: t.overview,
          type: t.type,
          task_status: t.task_status,
        }));

      entry.series = await briefSvc.loadSeries(entry);

      return { data: entry };
    },

    getBriefStarters: async (ctx) => {
      const briefSvc = strapi.service('api::volunteer-day.event-brief');
      const data = {};
      Object.keys(briefSvc.STARTER_BRIEFS).forEach((type) => {
        data[type] = briefSvc.starterFor(type);
      });
      ctx.set('Cache-Control', 'public, max-age=3600');
      return { data };
    },

    // Printable day-sheet JSON. Thin: parse params, delegate to the assembly
    // service, translate errors. Never queries the DB directly — that's what
    // keeps the JSON and HTML endpoints from drifting (see day-sheet.js).
    getDaySheet: async (ctx) => {
      const svc = strapi.service('api::volunteer-day.day-sheet');
      const { id } = ctx.params;
      if (!/^[0-9]{1,9}$/.test(String(id))) {
        return ctx.badRequest('Invalid volunteer day id');
      }
      let params;
      try {
        params = svc.parseSheetParams(ctx.query);
      } catch (err) {
        if (err.sheetParamError) return ctx.badRequest(err.message);
        throw err;
      }
      const sheet = await svc.assemble(Number(id), params);
      if (!sheet) return ctx.notFound('Volunteer day not found');
      ctx.set('Cache-Control', 'no-store');
      return { data: sheet };
    },

    // Printable day-sheet HTML. Every failure surface is plain text with no
    // reflection of the submitted input — set status/type/body directly
    // rather than the Koa helpers, which produce a JSON error envelope.
    getDaySheetHtml: async (ctx) => {
      const fail = (status, text) => {
        ctx.status = status;
        ctx.type = 'text/plain; charset=utf-8';
        ctx.body = text;
      };

      const svc = strapi.service('api::volunteer-day.day-sheet');
      const { id } = ctx.params;
      if (!/^[0-9]{1,9}$/.test(String(id))) {
        return fail(400, 'Invalid volunteer day id');
      }
      let params;
      try {
        params = svc.parseSheetParams(ctx.query);
      } catch (err) {
        if (err.sheetParamError) return fail(400, err.message);
        throw err;
      }
      const sheet = await svc.assemble(Number(id), params);
      if (!sheet) return fail(404, 'Volunteer day not found');
      ctx.set('Cache-Control', 'no-store');
      ctx.type = 'text/html; charset=utf-8';
      ctx.body = svc.renderHtml(sheet);
    },

    async create(ctx) {
      const { data } = ctx.request.body || {};

      if (!data) {
        return await super.create(ctx);
      }

      // Check for duplicate volunteer day with same startDatetime and garden
      if (data.startDatetime) {
        const duplicateWhere = {
          startDatetime: data.startDatetime,
        };

        // Extract garden ID from various possible formats
        let gardenId = null;
        if (data.garden) {
          if (typeof data.garden === 'object') {
            gardenId = data.garden.id || (data.garden.connect && data.garden.connect[0]?.id);
          } else {
            gardenId = data.garden;
          }
        }

        if (gardenId) {
          duplicateWhere.garden = {
            id: gardenId
          };
        }

        const existingEvent = await strapi.db.query('api::volunteer-day.volunteer-day').findMany({
          where: duplicateWhere,
          limit: 1,
        });

        if (existingEvent && existingEvent.length > 0) {
          return ctx.badRequest('A volunteer day with the same start date/time already exists' +
            (gardenId ? ' for this garden' : '') + '.');
        }
      }

      // Call the default create method if no duplicate found
      return await super.create(ctx);
    },

    // Events created by the recurring-template cron (and older imports) can
    // exist as a published row with no draft; updating one of those as-is
    // wipes its garden and every other relation. See ensureDraft().
    async update(ctx) {
      await ensureDraft('api::volunteer-day.volunteer-day', ctx.params.id);
      return await super.update(ctx);
    },

    getByUser: async ctx => {
      const authUser = ctx.state.user;
      let fullUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: authUser.id },
        populate: ['gardens']
      });
      if (!authUser) {
        return ctx.unauthorized('You must be logged in to access this resource');
      }

      // Extract populate from query params
      let populate = null;

      if (ctx.query.populate) {
        if (typeof ctx.query.populate === 'string') {
          if (ctx.query.populate === '*') {
            populate = '*';
          } else {
            populate = ctx.query.populate.split(',').map(field => field.trim());
          }
        } else if (Array.isArray(ctx.query.populate)) {
          populate = ctx.query.populate;
        } else if (typeof ctx.query.populate === 'object') {
          populate = Object.keys(ctx.query.populate);
        }
      }

      const gardenIds = fullUser.gardens.map(garden => garden.id);
      const queryOptions = {
        where: {
          publishedAt: { $notNull: true },
          garden: {
            id: {
              $in: gardenIds
            }
          },
          startDatetime: {
            $gt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
          },
          $and: [VdayHelper.notTrue('canceled')]
        }
      };

      if (populate !== null) {
        queryOptions.populate = populate;
      }

      const entries = await strapi.db.query('api::volunteer-day.volunteer-day').findMany(queryOptions);

      return entries;

    },

    getPublic: async ctx => {
      let page = null;
      let pageSize = null;

      if (ctx.query.pagination) {
        page = parseInt(ctx.query.pagination.page) || null;
        pageSize = parseInt(ctx.query.pagination.pageSize) || null;
      }
      else if (ctx.query['pagination[page]']) {
        page = parseInt(ctx.query['pagination[page]']) || null;
        pageSize = parseInt(ctx.query['pagination[pageSize]']) || null;
      }

      // v5 keeps a draft row and a published row per document; raw db.query
      // returns both, so restrict to the published row or events show twice.
      const where = {
        publishedAt: { $notNull: true },
        accessibility: 'Public',
        startDatetime: {
          $gt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
        },
        $and: [VdayHelper.notTrue('canceled')]
      };

      const populate = ['hero_image', 'garden', 'garden.hero_image', 'garden.organization'];

      let entries;
      let paginationMeta = null;

      if (page !== null && pageSize !== null) {
        const offset = (page - 1) * pageSize;
        const [results, total] = await Promise.all([
          strapi.db.query('api::volunteer-day.volunteer-day').findMany({
            where,
            orderBy: { startDatetime: 'desc' },
            populate,
            offset,
            limit: pageSize,
          }),
          strapi.db.query('api::volunteer-day.volunteer-day').count({ where }),
        ]);
        entries = results;
        paginationMeta = {
          page,
          pageSize,
          pageCount: Math.ceil(total / pageSize),
          total,
        };
      } else {
        entries = await strapi.db.query('api::volunteer-day.volunteer-day').findMany({
          where,
          orderBy: { startDatetime: 'desc' },
          populate,
        });
      }

      entries = entries.map(entry => {
        const hasVolunteerDayHeroImage = entry.hero_image && entry.hero_image.id;
        if (!hasVolunteerDayHeroImage && entry.garden && entry.garden.hero_image && entry.garden.hero_image.id) {
          entry.hero_image = entry.garden.hero_image;
        }
        return entry;
      });

      if (page !== null && pageSize !== null) {
        return {
          data: entries,
          meta: {
            pagination: paginationMeta
          }
        };
      }

      return entries;
    },

    getByGarden: async ctx => {
      let page = 1;
      let pageSize = 15;

      if (ctx.query.pagination) {
        page = parseInt(ctx.query.pagination.page) || 1;
        pageSize = parseInt(ctx.query.pagination.pageSize) || 15;
      }
      else if (ctx.query['pagination[page]']) {
        page = parseInt(ctx.query['pagination[page]']) || 1;
        pageSize = parseInt(ctx.query['pagination[pageSize]']) || 15;
      }

      try {
        const getByGardenPopulate = {
          hero_image: true,
          garden: {
            populate: { hero_image: true },
          },
          recurring_template: {
            populate: { hero_image: true },
          },
          garden_tasks: {
            populate: { primary_image: true },
          },
        };

        const where = {
          publishedAt: { $notNull: true },
          garden: {
            slug: ctx.params.slug,
          }
        };

        const offset = (page - 1) * pageSize;
        const [results, total] = await Promise.all([
          strapi.db.query('api::volunteer-day.volunteer-day').findMany({
            where,
            orderBy: { startDatetime: 'desc' },
            populate: getByGardenPopulate,
            offset,
            limit: pageSize,
          }),
          strapi.db.query('api::volunteer-day.volunteer-day').count({ where }),
        ]);

        const paginationMeta = {
          page,
          pageSize,
          pageCount: Math.ceil(total / pageSize),
          total,
        };

        const entries = results.map(entry => {
          const hasVolunteerDayHeroImage = entry.hero_image && entry.hero_image.id;
          if (!hasVolunteerDayHeroImage && entry.garden && entry.garden.hero_image && entry.garden.hero_image.id) {
            entry.hero_image = entry.garden.hero_image;
          }
          return entry;
        });

        ctx.body = {
          data: entries,
          meta: {
            pagination: paginationMeta
          }
        };
      } catch (err) {
        ctx.body = err;
      }
    },

    rsvpEvent: async ctx => {
      console.log("rsvp: ", ctx.params, ctx.request.body);
      const authUser = ctx.state.user;
      const body = ctx.request.body || {};
      const data = body.data || {};

      const userId = data.userId ?? authUser?.id;
      const phoneNumber = data.phoneNumber;

      if (!userId && !phoneNumber) {
        return ctx.badRequest(authUser
          ? 'Authenticated request: no user context (ensure JWT is sent)'
          : 'Must provide either userId or phoneNumber in data');
      }

      let userQuery;
      if (userId) {
        userQuery = { id: userId };
      } else {
        const normalized = normalizePhoneNumber(phoneNumber);
        if (!normalized.valid) {
          return ctx.badRequest(normalized.message);
        }
        userQuery = { phoneNumber: normalized.phoneNumber };
      }
      const user = await strapi.db.query("plugin::users-permissions.user").findOne({
        where: userQuery,
        populate: ['gardens']
      });

      if (userId && !user) {
        return ctx.notFound("User not found");
      }

      const event = await strapi.db.query("api::volunteer-day.volunteer-day").findOne({
        where: { id: ctx.params.id },
        populate: ["garden"]
      });

      if (!event) {
        return ctx.notFound("Event not found");
      }

      if (!event.garden) {
        return ctx.badRequest("Event has no associated garden");
      }

      const rsvpData = { event, user, userId: user?.id };

      if (userId) {
        return await eventHelper.rsvpEvent(ctx.params.id, rsvpData);
      }

      const alreadyMember = user?.gardens?.some(g => g.id === event.garden.id);
      if (!user || !alreadyMember) {
        console.log("inviting user");
        return await eventHelper.inviteUserEvent({ ...data, ...rsvpData });
      }

      rsvpData.userId = user.id;
      return await eventHelper.rsvpEvent(ctx.params.id, rsvpData);
    },

    testSms: async ctx => {
      try {
        const vDay = await findSmsDay(strapi, ctx.params.id);
        if (!vDay) {
          return ctx.notFound('Volunteer day not found');
        }
        const vGroup = await strapi.service('api::volunteer-day.volunteer-day').getVolunteerGroup(vDay);
        const copy = VdayHelper.buildUpcomingDayCopy(vDay);
        console.log("copy: ", copy);
        return {copy: copy, numVolunteers: vGroup.length}

      } catch (err) {
        console.log(err);
        return {error:"Failed to load this Volunteer Day."}
      }
    },

    groupSms: async ctx => {
      console.log("Endpoint triggered group SMS");
      const vDay = await findSmsDay(strapi, ctx.params.id);
      if (!vDay) {
        return ctx.notFound('Volunteer day not found');
      }

      if (vDay.canceled) {
        return ctx.badRequest('Cannot send SMS for a canceled event');
      }

      const copy = VdayHelper.buildUpcomingDayCopy(vDay);
      const sentInfo = strapi.service('api::volunteer-day.volunteer-day').sendGroupMsg(vDay, copy, { category: 'broadcast', source: 'volunteer-day.group' });

      return  sentInfo;
    },

    getGardenMedia: async ctx => {
      try {
        const { gardenId } = ctx.params;

        const volunteerDays = await strapi.db.query('api::volunteer-day.volunteer-day').findMany({
          where: {
            garden: {
              id: gardenId
            }
          },
          populate: ['hero_image', 'featured_gallery'],
          orderBy: { updatedAt: 'desc' }
        });

        const mediaMap = new Map();

        volunteerDays.forEach(vDay => {
          const lastUsed = vDay.updatedAt || vDay.startDatetime || vDay.createdAt;

          if (vDay.hero_image && vDay.hero_image.id) {
            const mediaId = vDay.hero_image.id;

            if (!mediaMap.has(mediaId) ||
                new Date(lastUsed) > new Date(mediaMap.get(mediaId).lastUsed)) {
              mediaMap.set(mediaId, {
                media: vDay.hero_image,
                lastUsed: lastUsed
              });
            }
          }

          if (vDay.featured_gallery && Array.isArray(vDay.featured_gallery)) {
            vDay.featured_gallery.forEach(galleryMedia => {
              if (galleryMedia && galleryMedia.id) {
                const mediaId = galleryMedia.id;

                if (!mediaMap.has(mediaId) ||
                    new Date(lastUsed) > new Date(mediaMap.get(mediaId).lastUsed)) {
                  mediaMap.set(mediaId, {
                    media: galleryMedia,
                    lastUsed: lastUsed
                  });
                }
              }
            });
          }
        });

        const mediaArray = Array.from(mediaMap.values())
          .sort((a, b) => {
            return new Date(b.lastUsed) - new Date(a.lastUsed);
          })
          .map(item => item.media);

        return mediaArray;
      } catch (err) {
        console.error('Error fetching garden media:', err);
        return ctx.badRequest('Failed to fetch media for this garden');
      }
    }
}));
