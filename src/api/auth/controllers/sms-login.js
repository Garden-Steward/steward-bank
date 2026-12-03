'use strict';

const REQUEST_OK_BODY = Object.freeze({
  ok: true,
  message: 'If that number belongs to a Garden Steward account, a login code has been sent.',
  resendAfterSeconds: 60,
  expiresInSeconds: 600,
});
const VERIFY_FAIL_MESSAGE = 'Invalid or expired code';

const EMAIL_REQUEST_OK_BODY = Object.freeze({
  ...REQUEST_OK_BODY,
  message: 'If that email belongs to a Garden Steward account, a login code has been sent.',
});

module.exports = ({ strapi }) => ({
  async request(ctx) {
    const { phoneNumber } = ctx.request.body || {};
    const result = await strapi.service('api::auth.sms-login').requestCode(phoneNumber);
    if (result.invalid) {
      return ctx.badRequest(result.message);
    }
    ctx.status = 200;
    ctx.body = { ...REQUEST_OK_BODY };
  },

  async verify(ctx) {
    const { phoneNumber, code } = ctx.request.body || {};
    const result = await strapi.service('api::auth.sms-login').verifyCode(phoneNumber, code);
    if (!result.ok) {
      return ctx.badRequest(VERIFY_FAIL_MESSAGE);
    }
    const userSchema = strapi.getModel('plugin::users-permissions.user');
    const user = await strapi.contentAPI.sanitize.output(result.user, userSchema, { auth: ctx.state.auth });
    ctx.status = 200;
    ctx.body = { jwt: result.jwt, user };
  },

  async requestEmail(ctx) {
    const { email } = ctx.request.body || {};
    const result = await strapi.service('api::auth.sms-login').requestEmailCode(email);
    if (result.invalid) {
      return ctx.badRequest(result.message);
    }
    ctx.status = 200;
    ctx.body = { ...EMAIL_REQUEST_OK_BODY };
  },

  async verifyEmail(ctx) {
    const { email, code } = ctx.request.body || {};
    const result = await strapi.service('api::auth.sms-login').verifyEmailCode(email, code);
    if (!result.ok) {
      return ctx.badRequest(VERIFY_FAIL_MESSAGE);
    }
    const userSchema = strapi.getModel('plugin::users-permissions.user');
    const user = await strapi.contentAPI.sanitize.output(result.user, userSchema, { auth: ctx.state.auth });
    ctx.status = 200;
    ctx.body = { jwt: result.jwt, user };
  },
});
