'use strict';

/**
 * Signed-out "I'm interested" on a project, confirmed by email.
 *
 * request(): find or soft-create the user and email them a confirmation link.
 *   Nothing is attached yet, so a typo'd or someone else's address never ends
 *   up on a project or a garden, and never gets texts.
 * confirm(): the link proves the email. Marks it verified, gives the account
 *   the Authenticated role if it has none, then adds them to the project's
 *   interested list and, if they ticked the box, to the project's garden.
 *
 * Reuses the user's email_verification_token / _expires fields (the phone
 * sign-up's), so there is no schema change.
 */

const crypto = require('crypto');
const { escapeHtml } = require('../../../utils/html');

const USER_UID = 'plugin::users-permissions.user';
const PROJECT_UID = 'api::project.project';
const FROM_ADDRESS = process.env.SMTP_FROM || 'noreply@steward.garden';
const SITE_URL = 'https://steward.garden';
const LINK_MS = 7 * 24 * 60 * 60 * 1000;
// Don't send another link to the same address within this long.
const RESEND_COOLDOWN_MS = 2 * 60 * 1000;

const tokenMatches = (stored, incoming) => {
  if (typeof stored !== 'string' || typeof incoming !== 'string') return false;
  if (!/^[0-9a-f]{64}$/.test(stored) || !/^[0-9a-f]{64}$/.test(incoming)) return false;
  return crypto.timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(incoming, 'hex'));
};

function confirmUrl(project, { token, userId, joinGarden }) {
  const query = `confirm=${token}&u=${userId}&p=${project.id}${joinGarden ? '&g=1' : ''}`;
  return project.garden?.slug && project.slug
    ? `${SITE_URL}/gardens/${project.garden.slug}/p/${project.slug}?${query}`
    : `${SITE_URL}/projects?${query}`;
}

function confirmEmail(project, { url, joinGarden }) {
  const title = escapeHtml(project.title);
  const gardenTitle = joinGarden && project.garden?.title ? escapeHtml(project.garden.title) : '';
  const what = gardenTitle ? `${title} and everything happening at ${gardenTitle}` : title;
  return {
    subject: `Confirm your email to get updates on ${project.title}`,
    html: `<p>Hi there,</p>
<p>Thanks for saying you're interested in <b>${title}</b>. Confirm your email and we'll keep you posted on ${what}.</p>
<p><a href="${url}"><b>Confirm my email</b></a></p>
<p style="color:#6b7280;font-size:12px">This link works for 7 days. If you didn't sign up on steward.garden, ignore this email and nothing will happen.</p>`,
  };
}

module.exports = ({ strapi }) => ({
  tokenMatches,

  /**
   * @returns {{ sent: boolean } | { notFound: true }}
   */
  async request(projectId, { email, name, phone, joinGarden }) {
    const project = await strapi.db.query(PROJECT_UID).findOne({
      where: { id: projectId },
      select: ['id', 'title', 'slug'],
      populate: { garden: { select: ['id', 'slug', 'title'] } },
    });
    if (!project) return { notFound: true };

    const users = strapi.db.query(USER_UID);
    let user = await users.findOne({ where: { email } });
    if (!user) {
      const userService = strapi.plugins['users-permissions']?.services?.user;
      if (!userService) throw new Error('User service unavailable');
      // Soft account: unusable password, unconfirmed, no role until the link
      // is clicked. They can set a password later with "forgot password".
      user = await userService.add({
        email,
        username: email,
        password: crypto.randomBytes(24).toString('hex'),
        confirmed: false,
        firstName: name || email.split('@')[0] || 'Supporter',
        phoneNumber: phone || null,
      });
    }

    // Throttle: this endpoint is public, so it must not become a way to flood
    // someone's inbox.
    const expires = user.email_verification_expires ? new Date(user.email_verification_expires).getTime() : 0;
    if (expires && expires - LINK_MS > Date.now() - RESEND_COOLDOWN_MS) {
      return { sent: false };
    }

    const token = crypto.randomBytes(32).toString('hex');
    await users.update({
      where: { id: user.id },
      data: {
        email_verification_token: token,
        email_verification_expires: new Date(Date.now() + LINK_MS).toISOString(),
      },
    });

    const wantsGarden = !!(joinGarden && project.garden);
    const message = confirmEmail(project, {
      url: confirmUrl(project, { token, userId: user.id, joinGarden: wantsGarden }),
      joinGarden: wantsGarden,
    });
    try {
      await strapi.plugins['email'].services.email.send({
        to: email,
        from: FROM_ADDRESS,
        subject: message.subject,
        html: message.html,
      });
    } catch (err) {
      strapi.log.error(`[interest] confirmation email for user ${user.id} failed:`, err);
      return { sent: false };
    }
    return { sent: true };
  },

  /**
   * @returns {{ invalid: true } | { interested: {id}[], joinedGarden: boolean }}
   */
  async confirm(projectId, { token, userId, joinGarden }) {
    const users = strapi.db.query(USER_UID);
    const user = await users.findOne({
      where: { id: userId },
      select: ['id', 'email_verification_token', 'email_verification_expires', 'email_confirmed'],
      populate: { role: { select: ['id'] } },
    });
    if (!user || !tokenMatches(user.email_verification_token, token)) return { invalid: true };
    if (!user.email_verification_expires || Date.now() > new Date(user.email_verification_expires).getTime()) {
      return { invalid: true };
    }

    const project = await strapi.db.query(PROJECT_UID).findOne({
      where: { id: projectId },
      populate: { interested: { select: ['id'] }, garden: { select: ['id', 'documentId'] } },
    });
    if (!project) return { invalid: true };

    const data = {
      email_confirmed: true,
      confirmed: true,
      // Single use.
      email_verification_token: null,
      email_verification_expires: null,
    };
    if (!user.role) {
      const role = await strapi.db.query('plugin::users-permissions.role').findOne({ where: { type: 'authenticated' } });
      if (role) data.role = role.id;
    }
    await users.update({ where: { id: user.id }, data });

    const current = (project.interested || []).map((u) => u.id);
    const next = current.includes(user.id) ? current : [...current, user.id];
    if (next !== current) {
      await strapi.db.query(PROJECT_UID).update({ where: { id: project.id }, data: { interested: next } });
    }

    let joinedGarden = false;
    if (joinGarden && project.garden?.documentId) {
      joinedGarden = await strapi.service('api::garden.garden').addVolunteer(project.garden.documentId, user.id);
    }

    return { interested: next.map((id) => ({ id })), joinedGarden };
  },
});
