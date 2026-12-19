// BRO-8869: wsj-otp-login.js crashed (FATAL, no cookie export) whenever its
// browser profile was still logged in, because /login redirects to the home
// page and the email box never renders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isAlreadyLoggedIn } = require('./wsj-login-state.js');

const session = [{ name: 'djcs_session', value: 'x', domain: '.wsj.com' }, { name: 'djcs_auto', value: 'y', domain: '.wsj.com' }];

test('a session cookie with an empty value does not count', () => {
  assert.equal(isAlreadyLoggedIn('https://www.wsj.com/', [{ name: 'djcs_session', value: '', domain: '.wsj.com' }]), false);
});

test('redirected to wsj.com home with a session cookie counts as logged in', () => {
  assert.equal(isAlreadyLoggedIn('https://www.wsj.com/', session), true);
});

test('still on the login or SSO host is not logged in', () => {
  assert.equal(isAlreadyLoggedIn('https://accounts.wsj.com/login', session), false);
  assert.equal(isAlreadyLoggedIn('https://sso.accounts.dowjones.com/login-page?x=1', session), false);
});

test('wsj.com without a session cookie is not logged in', () => {
  assert.equal(isAlreadyLoggedIn('https://www.wsj.com/', [{ name: 'djcs_route', domain: '.wsj.com' }]), false);
});

test('djcs_auto alone, on a dowjones.com cookie domain, still counts', () => {
  assert.equal(isAlreadyLoggedIn('https://www.wsj.com/', [{ name: 'djcs_auto', value: 'y', domain: '.dowjones.com' }]), true);
});

test('missing or empty cookie list is not logged in', () => {
  assert.equal(isAlreadyLoggedIn('https://www.wsj.com/', []), false);
  assert.equal(isAlreadyLoggedIn('https://www.wsj.com/', undefined), false);
});

test('a non-WSJ host (bot wall, captcha) is not logged in', () => {
  assert.equal(isAlreadyLoggedIn('https://geo.captcha-delivery.com/captcha/', session), false);
  assert.equal(isAlreadyLoggedIn('not a url', session), false);
});
