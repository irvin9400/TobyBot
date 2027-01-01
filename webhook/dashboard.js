// webhook/dashboard.js
// The web dashboard: set Toby up for a server from a web page instead of /setup.
//
//   /            the start page, with "Log in with Discord"
//   /dashboard   your servers: the ones Toby is in that you manage, and the rest with an invite link
//   /dashboard/<server id>   that server's settings (the same ones as /setup, checked the same way)
//
// You log in with Discord (OAuth2, "identify" and "guilds" only: Toby never sees your password or
// messages). Who may change a server is checked live on every page: you need Manage Server (or
// Administrator) in that server right now, not just when you logged in.
//
// Needs, in Railway's Variables:
//   DASHBOARD_URL=https://tobybot.irvinhouse.net
//   DISCORD_CLIENT_SECRET=... (Discord Developer Portal > your app > OAuth2 > Client Secret)
// And on the Developer Portal, under OAuth2 > Redirects, add: https://tobybot.irvinhouse.net/callback
// Until both variables are set, the pages just say the dashboard isn't switched on.
//
// Logins are kept in memory, so everyone has to log in again after Toby restarts or deploys.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const config = require('../config');
const settings = require('../utils/guildSettings');
const { TEXT_CHANNELS, findProblems, saveSetup, postSetupMessages } = require('../utils/setupCore');

const API = 'https://discord.com/api/v10';
const SESSION_HOURS = 12;
const SESSION_COOKIE = 'toby_sid';
const STATE_COOKIE = 'toby_state';

// What Toby asks for when you invite him from the dashboard
const INVITE_PERMISSIONS = PermissionsBitField.resolve([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
]).toString();

const sessions = new Map(); // session id -> { userId, username, avatar, accessToken, guilds, csrf, flash, expires }

function enabled() {
  return Boolean(config.dashboardUrl && config.discordClientSecret && config.clientId);
}

// ---------- Small helpers ----------

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, name, value, maxAgeSeconds) {
  const secure = config.dashboardUrl.startsWith('https://') ? '; Secure' : '';
  res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`);
}

function randomId() {
  return crypto.randomBytes(32).toString('hex');
}

function sameToken(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  return bufA.length === bufB.length && bufA.length > 0 && crypto.timingSafeEqual(bufA, bufB);
}

function getSession(req) {
  const id = readCookies(req)[SESSION_COOKIE];
  const session = id && sessions.get(id);
  if (!session) return null;
  if (Date.now() > session.expires) {
    sessions.delete(id);
    return null;
  }
  return session;
}

// Old logins are cleared out now and then
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now > s.expires) sessions.delete(id);
}, 60 * 60 * 1000).unref();

async function discordGet(path, accessToken) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Discord ${path} answered ${res.status}`);
  return res.json();
}

function canManage(permissions, owner) {
  if (owner) return true;
  const bits = BigInt(permissions || '0');
  return (bits & PermissionFlagsBits.Administrator) !== 0n || (bits & PermissionFlagsBits.ManageGuild) !== 0n;
}

function iconUrl(guild) {
  return guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128` : null;
}

function avatarUrl(session) {
  return session.avatar
    ? `https://cdn.discordapp.com/avatars/${session.userId}/${session.avatar}.png?size=64`
    : 'https://cdn.discordapp.com/embed/avatars/0.png';
}

// ---------- Page layout ----------

const STYLE = `
:root { --bg:#0f1016; --panel:#181a24; --panel2:#20232f; --line:#2c3040; --text:#ecedf3; --muted:#9a9db0;
  --accent:#8a5cff; --accent2:#a985ff; --good:#4fd18b; --bad:#ff6b6b; --warn:#ffcd3c; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
a { color:var(--accent2); }
header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 20px; border-bottom:1px solid var(--line); background:var(--panel); }
.brand { display:flex; align-items:center; gap:10px; font-weight:700; font-size:18px; color:var(--text); text-decoration:none; }
.brand .dot { width:30px; height:30px; border-radius:9px; background:linear-gradient(135deg,var(--accent),#ff6fb5); display:grid; place-items:center; font-size:16px; }
.who { display:flex; align-items:center; gap:10px; color:var(--muted); font-size:14px; }
.who img { width:28px; height:28px; border-radius:50%; }
main { max-width:860px; margin:0 auto; padding:28px 16px 60px; }
h1 { font-size:26px; margin:0 0 6px; }
h2 { font-size:18px; margin:28px 0 10px; }
p.lead { color:var(--muted); margin:0 0 22px; }
.btn { display:inline-block; border:0; border-radius:10px; padding:11px 18px; font-weight:600; font-size:15px; cursor:pointer; text-decoration:none; color:#fff; background:var(--accent); }
.btn:hover { background:var(--accent2); }
.btn.ghost { background:var(--panel2); color:var(--text); border:1px solid var(--line); }
.hero { text-align:center; padding:60px 10px; }
.hero h1 { font-size:34px; }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:12px; }
.server { display:flex; align-items:center; gap:12px; padding:14px; border-radius:12px; background:var(--panel); border:1px solid var(--line); text-decoration:none; color:var(--text); }
.server:hover { border-color:var(--accent); }
.server .icon { width:44px; height:44px; border-radius:12px; background:var(--panel2); display:grid; place-items:center; font-weight:700; flex:none; overflow:hidden; }
.server .icon img { width:100%; height:100%; }
.server small { display:block; color:var(--muted); font-size:13px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:20px; margin-bottom:16px; }
label { display:block; font-weight:600; margin:14px 0 6px; }
label:first-child { margin-top:0; }
.hint { color:var(--muted); font-size:13px; font-weight:400; margin-top:4px; }
select { width:100%; padding:10px 12px; border-radius:9px; border:1px solid var(--line); background:var(--panel2); color:var(--text); font-size:15px; }
.check { display:flex; gap:10px; align-items:flex-start; margin:12px 0; font-weight:400; }
.check input { margin-top:5px; width:18px; height:18px; accent-color:var(--accent); }
.notice { border-radius:12px; padding:14px 16px; margin-bottom:18px; border:1px solid; }
.notice.good { background:rgba(79,209,139,.08); border-color:rgba(79,209,139,.4); }
.notice.bad { background:rgba(255,107,107,.08); border-color:rgba(255,107,107,.4); }
.notice ul { margin:8px 0 0; padding-left:20px; }
.req { color:var(--bad); }
footer { text-align:center; color:var(--muted); font-size:13px; padding:30px; }
`;

function page(title, body, session) {
  const who = session
    ? `<div class="who"><img src="${esc(avatarUrl(session))}" alt="">${esc(session.username)} · <a href="/logout">Log out</a></div>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Toby</title><style>${STYLE}</style></head><body>
<header><a class="brand" href="/"><span class="dot">🛡️</span>Toby</a>${who}</header>
<main>${body}</main><footer>Toby · Irvin's Networks</footer></body></html>`;
}

function notice(kind, title, items = []) {
  const list = items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : '';
  return `<div class="notice ${kind}"><strong>${title}</strong>${list}</div>`;
}

// Discord's **bold** in problem messages, turned into HTML (after escaping)
function md(text) {
  return esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

// ---------- The routes ----------

function registerDashboardRoutes(app, client) {
  const limiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false });
  const form = express.urlencoded({ extended: false, limit: '20kb' });
  for (const path of ['/', '/login', '/callback', '/logout', '/dashboard']) app.use(path, limiter);

  const off = (res) =>
    res
      .status(503)
      .send(page('Not switched on', `<div class="hero"><h1>The dashboard isn't switched on yet</h1><p class="lead">Set DASHBOARD_URL and DISCORD_CLIENT_SECRET in Railway, then redeploy.</p></div>`));

  // Start page
  app.get('/', (req, res) => {
    const session = enabled() ? getSession(req) : null;
    if (session) return res.redirect('/dashboard');
    res.send(
      page(
        'Set up Toby',
        `<div class="hero"><h1>Set up Toby for your server</h1>
<p class="lead">Verification, the mod role, the honeypot and logging, all from one page.</p>
${enabled() ? '<a class="btn" href="/login">Log in with Discord</a>' : '<p class="lead">The dashboard isn\'t switched on yet.</p>'}</div>`,
        null
      )
    );
  });

  // Off to Discord to log in
  app.get('/login', (req, res) => {
    if (!enabled()) return off(res);
    const state = randomId();
    setCookie(res, STATE_COOKIE, state, 600);
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      redirect_uri: `${config.dashboardUrl}/callback`,
      scope: 'identify guilds',
      state,
    });
    res.redirect(`https://discord.com/oauth2/authorize?${params}`);
  });

  // Back from Discord
  app.get('/callback', async (req, res) => {
    if (!enabled()) return off(res);
    const { code, state } = req.query;
    const expected = readCookies(req)[STATE_COOKIE];
    setCookie(res, STATE_COOKIE, '', 0);
    if (!code || !sameToken(state, expected)) {
      return res.status(400).send(page('Login failed', `<div class="hero"><h1>That login didn't work</h1><p class="lead">It may have timed out. <a href="/login">Try again</a>.</p></div>`));
    }
    try {
      const tokenRes = await fetch(`${API}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.discordClientSecret,
          grant_type: 'authorization_code',
          code: String(code),
          redirect_uri: `${config.dashboardUrl}/callback`,
        }),
      });
      if (!tokenRes.ok) throw new Error(`token exchange answered ${tokenRes.status}`);
      const token = await tokenRes.json();
      const [user, guilds] = await Promise.all([discordGet('/users/@me', token.access_token), discordGet('/users/@me/guilds', token.access_token)]);

      const id = randomId();
      sessions.set(id, {
        userId: user.id,
        username: user.global_name || user.username,
        avatar: user.avatar,
        accessToken: token.access_token,
        guilds,
        csrf: randomId(),
        flash: null,
        expires: Date.now() + SESSION_HOURS * 3600 * 1000,
      });
      setCookie(res, SESSION_COOKIE, id, SESSION_HOURS * 3600);
      console.log(`[dashboard] ${user.username} (${user.id}) logged in`);
      res.redirect('/dashboard');
    } catch (err) {
      console.error('[dashboard] Login failed:', err.message);
      res.status(502).send(page('Login failed', `<div class="hero"><h1>Couldn't finish logging in</h1><p class="lead">Discord didn't answer as expected. <a href="/login">Try again</a>.</p></div>`));
    }
  });

  app.get('/logout', (req, res) => {
    const id = readCookies(req)[SESSION_COOKIE];
    if (id) sessions.delete(id);
    setCookie(res, SESSION_COOKIE, '', 0);
    res.redirect('/');
  });

  // Your servers
  app.get('/dashboard', async (req, res) => {
    if (!enabled()) return off(res);
    const session = getSession(req);
    if (!session) return res.redirect('/login');

    // Refresh the list (servers you've joined or left since logging in)
    if (req.query.refresh) {
      try {
        session.guilds = await discordGet('/users/@me/guilds', session.accessToken);
      } catch {
        return res.redirect('/login');
      }
    }

    const managed = session.guilds.filter((g) => canManage(g.permissions, g.owner));
    const withToby = managed.filter((g) => client.guilds.cache.has(g.id));
    const without = managed.filter((g) => !client.guilds.cache.has(g.id));

    const tile = (g, href, sub, external) => {
      const icon = iconUrl(g) ? `<img src="${esc(iconUrl(g))}" alt="">` : esc(g.name.slice(0, 1).toUpperCase());
      return `<a class="server" href="${esc(href)}"${external ? ' target="_blank" rel="noopener"' : ''}><span class="icon">${icon}</span><span>${esc(g.name)}<small>${sub}</small></span></a>`;
    };
    const invite = (g) =>
      `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: config.clientId, permissions: INVITE_PERMISSIONS, scope: 'bot applications.commands', guild_id: g.id, disable_guild_select: 'true' })}`;

    const body = `<h1>Your servers</h1><p class="lead">Servers where you have Manage Server. <a href="/dashboard?refresh=1">Refresh the list</a></p>
<h2>Toby is here</h2>
${withToby.length ? `<div class="grid">${withToby.map((g) => tile(g, `/dashboard/${g.id}`, settings.getStored(g.id).verifiedRoleId ? 'Set up · Change settings' : 'Not set up yet')).join('')}</div>` : '<p class="lead">None yet.</p>'}
<h2>Add Toby</h2>
${without.length ? `<div class="grid">${without.map((g) => tile(g, invite(g), 'Invite Toby', true)).join('')}</div>` : '<p class="lead">Toby is in every server you manage.</p>'}`;
    res.send(page('Your servers', body, session));
  });

  // Who can change this server: checked live, every time
  async function loadServer(req, res) {
    if (!enabled()) {
      off(res);
      return null;
    }
    const session = getSession(req);
    if (!session) {
      res.redirect('/login');
      return null;
    }
    const guild = /^\d{15,25}$/.test(req.params.id) ? client.guilds.cache.get(req.params.id) : null;
    const member = guild ? await guild.members.fetch(session.userId).catch(() => null) : null;
    const allowed = member && (guild.ownerId === member.id || member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (!allowed) {
      res.status(403).send(page('No access', `<div class="hero"><h1>You can't change that server</h1><p class="lead">You need Manage Server there, and Toby has to be in it. <a href="/dashboard">Back to your servers</a></p></div>`, session));
      return null;
    }
    const me = guild.members.me || (await guild.members.fetchMe());
    return { session, guild, me };
  }

  function renderServer(res, { session, guild, me }, { flash, problems, values }) {
    const stored = settings.getStored(guild.id);
    // What to show selected: what they just tried (after a problem), or what's saved now
    const current = values || {
      verifyChannel: stored.verifyChannelId || '',
      verifiedRole: settings.verifiedRoleId(guild) || '',
      modRole: stored.modRoleId || settings.modRoleIds(guild)[0] || '',
      unverifiedRole: settings.unverifiedRoleId(guild) || '',
      honeypotChannel: stored.honeypotChannelId || '',
      logChannel: settings.modLogChannelId(guild) || '',
      ageAlertChannel: stored.ageAlertChannelId || '',
      askNickname: stored.askNickname === true,
    };
    const firstTime = !stored.verifiedRoleId;

    const channels = [...guild.channels.cache.values()]
      .filter((c) => TEXT_CHANNELS.includes(c.type))
      .sort((a, b) => (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1) || a.rawPosition - b.rawPosition);
    const roles = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && !r.managed).sort((a, b) => b.position - a.position);
    const myTop = me.roles.highest;

    const channelSelect = (name, optional) =>
      `<select name="${name}">${optional ? '<option value="">None</option>' : '<option value="">Pick a channel…</option>'}${channels
        .map((c) => `<option value="${c.id}"${current[name] === c.id ? ' selected' : ''}>${esc(c.parent ? `${c.parent.name} › ` : '')}#${esc(c.name)}</option>`)
        .join('')}</select>`;
    const roleSelect = (name, optional) =>
      `<select name="${name}">${optional ? '<option value="">None</option>' : '<option value="">Pick a role…</option>'}${roles
        .map((r) => `<option value="${r.id}"${current[name] === r.id ? ' selected' : ''}>@${esc(r.name)}${r.comparePositionTo(myTop) >= 0 ? ' (above Toby)' : ''}</option>`)
        .join('')}</select>`;

    let notices = '';
    if (flash) notices += flash;
    if (problems && problems.length) notices += notice('bad', 'Nothing was changed. Fix these and save again:', problems.map(md));

    const body = `<p><a href="/dashboard">← Your servers</a></p>
<h1>${esc(guild.name)}</h1><p class="lead">The same settings as <code>/setup</code>. Changes apply straight away.</p>
${notices}
<form method="post" action="/dashboard/${guild.id}">
<input type="hidden" name="csrf" value="${esc(session.csrf)}">
<div class="card">
<label>Verification channel <span class="req">*</span><div class="hint">Where the Verify button is posted.</div></label>${channelSelect('verifyChannel')}
<label>Verified role <span class="req">*</span><div class="hint">Given to members when they verify. Toby's role must be above it.</div></label>${roleSelect('verifiedRole')}
<label>Mod/support role <span class="req">*</span><div class="hint">Can use mod commands.</div></label>${roleSelect('modRole')}
<label>Unverified role<div class="hint">Optional: given to new members until they verify.</div></label>${roleSelect('unverifiedRole', true)}
</div>
<div class="card">
<label>Honeypot channel<div class="hint">A trap: anyone who posts in it is removed from the server.</div></label>${channelSelect('honeypotChannel', true)}
<label>Log channel<div class="hint">Where mod actions and honeypot catches are logged.</div></label>${channelSelect('logChannel', true)}
<label>Under-13 alerts channel<div class="hint">Where staff are told when someone says they're under 13. None = the log channel.</div></label>${channelSelect('ageAlertChannel', true)}
</div>
<div class="card">
<label class="check"><input type="checkbox" name="askNickname" value="1"${current.askNickname ? ' checked' : ''}><span><strong>Ask for a nickname when verifying</strong><div class="hint">"What would you like to be called?" The answer becomes their name in the server. Toby needs Manage Nicknames.</div></span></label>
<label class="check"><input type="checkbox" name="postVerify" value="1"${firstTime ? ' checked' : ''}><span><strong>Post the verify notice and button</strong><div class="hint">Tick this the first time, or if you've changed the verification channel.</div></span></label>
<label class="check"><input type="checkbox" name="postHoneypot" value="1"${firstTime ? ' checked' : ''}><span><strong>Post the warning in the honeypot channel</strong></span></label>
</div>
<button class="btn" type="submit">Save</button>
</form>`;
    res.send(page(guild.name, body, session));
  }

  app.get('/dashboard/:id', async (req, res) => {
    const ctx = await loadServer(req, res);
    if (!ctx) return;
    const flash = ctx.session.flash;
    ctx.session.flash = null;
    renderServer(res, ctx, { flash });
  });

  app.post('/dashboard/:id', form, async (req, res) => {
    const ctx = await loadServer(req, res);
    if (!ctx) return;
    const { session, guild, me } = ctx;
    if (!sameToken(req.body.csrf, session.csrf)) {
      return res.status(403).send(page('Try again', `<div class="hero"><h1>That form was out of date</h1><p class="lead"><a href="/dashboard/${guild.id}">Open the settings again</a> and save.</p></div>`, session));
    }

    const pick = (key) => (typeof req.body[key] === 'string' ? req.body[key] : '');
    const channel = (key) => {
      const c = guild.channels.cache.get(pick(key));
      return c && TEXT_CHANNELS.includes(c.type) ? c : null;
    };
    const role = (key) => guild.roles.cache.get(pick(key)) || null;

    // On the dashboard, "None" clears an optional setting
    const choice = {
      verifyChannel: channel('verifyChannel'),
      verifiedRole: role('verifiedRole'),
      modRole: role('modRole'),
      unverifiedRole: role('unverifiedRole'),
      honeypotChannel: channel('honeypotChannel'),
      logChannel: channel('logChannel'),
      ageAlertChannel: channel('ageAlertChannel'),
      askNickname: pick('askNickname') === '1',
    };
    const values = {
      verifyChannel: pick('verifyChannel'),
      verifiedRole: pick('verifiedRole'),
      modRole: pick('modRole'),
      unverifiedRole: pick('unverifiedRole'),
      honeypotChannel: pick('honeypotChannel'),
      logChannel: pick('logChannel'),
      ageAlertChannel: pick('ageAlertChannel'),
      askNickname: choice.askNickname,
    };

    const name = (x) => (x.constructor?.name === 'Role' ? `@${x.name}` : `#${x.name}`);
    const problems = findProblems(guild, me, choice, name);
    if (problems.length) return renderServer(res, ctx, { problems, values });

    saveSetup(guild, choice, session.userId);
    const { posted, failed } = await postSetupMessages(choice, { verify: pick('postVerify') === '1', honeypot: pick('postHoneypot') === '1' }, name);
    console.log(`[dashboard] ${session.username} (${session.userId}) saved the setup for ${guild.name} (${guild.id})`);

    const items = [];
    if (posted.length) items.push(esc(`Posted ${posted.join(', and ')}.`));
    if (failed.length) items.push(esc(`Couldn't post ${failed.join(', or ')}. Check Toby's permissions there.`));
    if (choice.askNickname && !me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
      items.push("The nickname question is on, but Toby doesn't have <strong>Manage Nicknames</strong>, so he can't set anyone's nickname.");
    }
    session.flash = notice(failed.length ? 'bad' : 'good', 'Saved!', items);
    res.redirect(`/dashboard/${guild.id}`);
  });
}

module.exports = { registerDashboardRoutes };
