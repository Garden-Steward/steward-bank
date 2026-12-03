'use strict';

/**
 * garden service with in-memory cache
 */

const { createCoreService } = require('@strapi/strapi').factories;

// In-memory cache for gardens
let gardenCache = null;
let cacheInitialized = false;

module.exports = createCoreService('api::garden.garden', ({ strapi }) =>  ({
  
  /**
   * Initialize the garden cache on startup
   */
  async initializeCache() {
    try {
      const gardens = await strapi.db.query('api::garden.garden').findMany({});
      // Strapi v5 stores a garden's draft and published versions as two rows
      // sharing one documentId and one sms_slug. Volunteers get linked to
      // whichever row this cache hands back, while events resolve their garden
      // relation to the published row, so always prefer the published row here
      // rather than letting row order decide.
      gardenCache = gardens.reduce((acc, garden) => {
        if (!garden.sms_slug) {
          return acc;
        }
        const slug = garden.sms_slug.toLowerCase();
        const existing = acc[slug];
        if (!existing || (!existing.publishedAt && garden.publishedAt)) {
          acc[slug] = garden;
        }
        return acc;
      }, {});
      cacheInitialized = true;
      console.log(`✅ Garden cache initialized with ${Object.keys(gardenCache).length} gardens`);
      console.log(`   SMS slugs:`, Object.keys(gardenCache).join(', '));
      return gardenCache;
    } catch (err) {
      console.error('❌ Failed to initialize garden cache:', err);
      cacheInitialized = false;
    }
  },

  /**
   * Invalidate cache and reload
   */
  async refreshCache() {
    console.log('🔄 Refreshing garden cache...');
    gardenCache = null;
    cacheInitialized = false;
    return this.initializeCache();
  },

  /**
   * Fast SMS slug lookup from cache
   * @param {string} smsSlug - The SMS slug to lookup
   * @returns {object} Garden object or null
   */
  async findBySmsSlug(smsSlug) {
    // Initialize cache if needed
    if (!cacheInitialized || !gardenCache) {
      await this.initializeCache();
    }

    const normalized = smsSlug.toLowerCase();
    return gardenCache[normalized] || null;
  },

  /**
   * Get all cached gardens
   */
  async getCachedGardens() {
    if (!cacheInitialized || !gardenCache) {
      await this.initializeCache();
    }
    return Object.values(gardenCache);
  },

  async unsubscribeUser(user) {
    user.gardens = [];
    user.activeGarden = null;
    return strapi.db.query("plugin::users-permissions.user").update({where:{id: user.id}, data: user});
  },

  /**
   * If an interest with tag "Temporary" exists, attach this garden to it and
   * give all current managers/volunteers a matching user-garden-interest so
   * Temporary-targeted SMS and volunteer-day logic applies until cleartemp runs.
   */
  async ensureTemporaryInterestForNewGarden(gardenId) {
    const temporary = await strapi.db.query('api::interest.interest').findOne({
      where: { tag: 'Temporary' },
      populate: ['gardens'],
    });
    if (!temporary) {
      return;
    }

    const alreadyLinked = (temporary.gardens || []).some((g) => g.id === gardenId);
    if (!alreadyLinked) {
      await strapi.db.query('api::interest.interest').update({
        where: { id: temporary.id },
        data: {
          gardens: { connect: [gardenId] },
        },
      });
    }

    const garden = await strapi.db.query('api::garden.garden').findOne({
      where: { id: gardenId },
      populate: ['managers', 'volunteers'],
    });
    if (!garden) {
      return;
    }

    const userIds = new Set();
    for (const u of garden.managers || []) {
      userIds.add(u.id);
    }
    for (const u of garden.volunteers || []) {
      userIds.add(u.id);
    }

    for (const userId of userIds) {
      const existing = await strapi.db.query('api::user-garden-interest.user-garden-interest').findOne({
        where: {
          garden: gardenId,
          user: userId,
          interest: temporary.id,
        },
      });
      if (existing) {
        continue;
      }
      await strapi.db.query('api::user-garden-interest.user-garden-interest').create({
        data: {
          user: userId,
          garden: gardenId,
          interest: temporary.id,
          publishedAt: new Date(),
        },
      });
    }
  },

  /**
   * Add a user to a garden's volunteers (every row: draft and published), the
   * same membership the SMS join and the member menu use. Sets their active
   * garden if they have none and sends the garden's welcome email on a first
   * join. Managers are left alone. Returns true only if they newly joined.
   */
  async addVolunteer(gardenDocumentId, userId) {
    const rows = await strapi.db.query('api::garden.garden').findMany({
      where: { documentId: gardenDocumentId },
      select: ['id', 'documentId', 'publishedAt'],
      populate: { volunteers: { select: ['id'] }, managers: { select: ['id'] } },
    });
    if (!rows.length) return false;
    const inList = (key) => rows.some((r) => (r[key] || []).some((u) => u.id === userId));
    if (inList('volunteers') || inList('managers')) return false;

    for (const row of rows) {
      await strapi.db.query('api::garden.garden').update({
        where: { id: row.id },
        data: { volunteers: { connect: [userId] } },
      });
    }

    const live = rows.find((r) => r.publishedAt) || rows[0];
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
      select: ['id'],
      populate: { activeGarden: { select: ['id'] } },
    });
    if (user && !user.activeGarden) {
      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: userId },
        data: { activeGarden: live.id },
      });
    }

    // Fire-and-forget, like the SMS join: never fail the signup over email.
    Promise.resolve()
      .then(() => strapi.service('api::email.welcome').sendOnJoin(userId, live.id))
      .catch((err) => strapi.log.error(`[welcome email] garden join for user ${userId} failed:`, err));
    return true;
  },
}));

