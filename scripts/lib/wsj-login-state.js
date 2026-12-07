'use strict';

// BRO-8869: logged in = we are off the login/SSO hosts and hold a Dow Jones
// session cookie. Both are needed: a bot wall can also bounce away from
// accounts.wsj.com, and a stale cookie alone does not prove a live session.
function isAlreadyLoggedIn(url, cookies) {
  let host = '';
  try { host = new URL(url).hostname; } catch { return false; }
  if (/(^|\.)accounts\.wsj\.com$|dowjones\.com$|^sso\./.test(host)) return false;
  if (!/(^|\.)wsj\.com$/.test(host)) return false;
  return (cookies || []).some(
    (c) => /^djcs_(session|auto)$/.test(c.name) && /wsj\.com|dowjones\.com/.test(c.domain)
  );
}

module.exports = { isAlreadyLoggedIn };
