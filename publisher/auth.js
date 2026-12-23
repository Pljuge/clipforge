/**
 * One-time authorisation. Run this once, click Allow, never think about it again.
 *
 *   node publisher/auth.js
 *
 * This is the loopback flow Google publishes for desktop apps: we start a tiny
 * web server on 127.0.0.1, send you to Google's consent screen, and catch the
 * code Google redirects back with. You are the one who signs in and clicks
 * Allow - your password never passes through here.
 *
 * What lands on disk is a refresh token in data/publisher/token.json. Treat it like
 * a password: it grants upload rights to your channel until you revoke it at
 * myaccount.google.com/permissions.
 */
import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { credentials, saveToken, myChannel, SCOPES, TOKEN_FILE } from './youtube.js';

const PORT = Number(process.env.YOUTUBE_AUTH_PORT) || 5178;
const REDIRECT = `http://127.0.0.1:${PORT}`;

const { clientId, clientSecret } = credentials();

// PKCE. Not strictly required for a desktop client that also sends a secret,
// but it costs ten lines and closes the window where a local process could
// race us for the authorisation code.
const verifier = crypto.randomBytes(48).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const state = crypto.randomBytes(16).toString('hex');

/**
 * Which Google account this is for. With several accounts signed into one
 * browser, Google will happily authorise the *default* one and never ask - and
 * the mistake is invisible until the publisher uploads to the wrong channel. Naming the
 * account here pre-selects it, and select_account forces the chooser to appear
 * rather than silently picking.
 */
const ACCOUNT = (process.env.YOUTUBE_ACCOUNT || '').trim();

const params = {
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: SCOPES.join(' '),
  // offline + consent is what makes Google hand back a refresh token. Without
  // prompt=consent a second authorisation returns an access token only, and
  // every upload after the first hour fails.
  access_type: 'offline',
  // Just 'consent'. Google documents prompt as a space-delimited list, but
  // 'select_account consent' is rejected as invalid_request on installed-app
  // clients. Picking the right account is handled by login_hint below and by
  // running this in a Chrome profile that holds only that account.
  prompt: 'consent',
  include_granted_scopes: 'true',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state,
};
if (ACCOUNT) params.login_hint = ACCOUNT;

const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams(params);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT);
  if (url.pathname !== '/') {
    res.writeHead(404).end();
    return;
  }

  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');

  if (error) {
    reply(res, 'Authorisation cancelled', `Google said: ${error}. Nothing was saved.`);
    finish(1, `Authorisation cancelled: ${error}`);
    return;
  }
  if (url.searchParams.get('state') !== state) {
    reply(res, 'Rejected', 'That response did not match the request the publisher sent. Nothing was saved.');
    finish(1, 'State mismatch - the callback did not come from the request we started.');
    return;
  }
  if (!code) {
    res.writeHead(400).end('No code.');
    return;
  }

  try {
    const token = await exchange(code);
    if (!token.refresh_token) {
      throw new Error(
        'Google returned no refresh token. Revoke its access at myaccount.google.com/permissions and run this again.',
      );
    }

    saveToken({
      refresh_token: token.refresh_token,
      scope: token.scope,
      authorisedAt: new Date().toISOString(),
    });

    const channel = await myChannel();
    reply(
      res,
      'ClipForge is connected',
      `It will post to <b>${escapeHtml(channel.title)}</b>. You can close this tab.`,
    );

    console.log(`\n  Authorised. Token saved to ${TOKEN_FILE}`);
    console.log(`\n  Channel      ${channel.title}`);
    console.log(`  Channel id   ${channel.id}`);
    console.log(`  Videos       ${channel.videos}`);
    console.log(`  Subscribers  ${channel.subscribers}`);
    console.log('\n  Check this is the right channel before letting it upload anything.');
    console.log('  Revoke any time at https://myaccount.google.com/permissions\n');
    finish(0);
  } catch (failure) {
    reply(res, 'Something went wrong', escapeHtml(failure.message));
    finish(1, failure.message);
  }
});

async function exchange(code) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(
      `${data.error || response.status}: ${data.error_description || 'token exchange failed'}`,
    );
  }
  return data;
}

function reply(res, heading, detail) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>${heading}</title>` +
      '<body style="font:16px/1.6 system-ui,sans-serif;max-width:34rem;margin:18vh auto;padding:0 1.5rem">' +
      `<h1 style="font-size:1.4rem;margin:0 0 .5rem">${heading}</h1><p>${detail}</p></body>`,
  );
}

function finish(code, message) {
  if (message) console.error(`\n  ${message}\n`);
  // Let the browser finish rendering the reply before the socket dies.
  setTimeout(() => {
    server.close();
    process.exit(code);
  }, 400);
}

function escapeHtml(text) {
  return String(text).replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log('\n  Opening Google so you can approve ClipForge.');
  console.log('  Sign in as the account whose channel it should post to, then click Allow.');
  console.log(`\n  If no browser opens, paste this in yourself:\n\n  ${authUrl}\n`);
  open(authUrl);
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `\n  Port ${PORT} is busy. Free it, or run with a different one:\n  YOUTUBE_AUTH_PORT=5179 node publisher/auth.js\n`,
    );
    process.exit(1);
  }
  throw error;
});

/** Where Chrome usually lives on Windows. First hit wins. */
function findChrome() {
  return [
    `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  ].find((candidate) => {
    try {
      return fs.existsSync(candidate);
    } catch {
      return false;
    }
  });
}

/**
 * Open the consent URL.
 *
 * Never through `cmd /c start`. In cmd, `&` separates commands, and an OAuth URL
 * is mostly `&` - the shell silently truncates it after client_id, and Google
 * rejects the request with "Required parameter is missing: response_type". We
 * spawn the browser binary directly so no shell ever parses the URL.
 *
 * YOUTUBE_BROWSER_PROFILE picks a Chrome profile by its *directory* name
 * ("Default", "Profile 1", ...), not the name Chrome displays.
 */
function open(url) {
  const profile = (process.env.YOUTUBE_BROWSER_PROFILE || '').trim();

  if (process.platform === 'win32') {
    const chrome = findChrome();
    if (chrome) {
      try {
        spawn(chrome, profile ? [`--profile-directory=${profile}`, url] : [url], {
          detached: true,
          stdio: 'ignore',
        }).unref();
        return;
      } catch {
        /* fall through to the default browser */
      }
    }
    // rundll32 hands the URL to the default browser without a shell, so the
    // query string survives intact.
    try {
      spawn('rundll32', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    } catch {
      /* the URL is printed above; opening it is a convenience, not a requirement */
    }
    return;
  }

  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* same - the URL is printed above */
  }
}
