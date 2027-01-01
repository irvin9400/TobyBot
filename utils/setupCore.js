// utils/setupCore.js
// The checks and saving behind server setup, shared by the /setup command and the web dashboard
// (webhook/dashboard.js), so both follow exactly the same rules.
//
// A "choice" is what someone picked:
//   { verifyChannel, verifiedRole, modRole, honeypotChannel, logChannel, unverifiedRole,
//     ageAlertChannel, askNickname }
// Channels and roles are discord.js objects. For the optional ones:
//   undefined = leave what was saved before (how /setup treats options you leave out)
//   null      = clear it (the dashboard's "None")

const { PermissionFlagsBits, ChannelType, EmbedBuilder } = require('discord.js');
const settings = require('./guildSettings');
const { buildPanelMessage, buildNoticeMessage } = require('./captcha');

const TEXT_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

function honeypotWarning() {
  const embed = new EmbedBuilder()
    .setTitle('🚫 Do not post here')
    .setDescription(
      'This channel is a trap for spam bots.\n\n' +
        '**Anyone who sends a message here is removed from the server automatically.** ' +
        'There is nothing to see here, so please leave it alone.'
    )
    .setColor(0xe44848);
  return { embeds: [embed] };
}

// What the bot is missing in a channel it needs to post in ('' if nothing)
function missingToPost(channel, me) {
  const perms = channel.permissionsFor(me);
  const missing = [];
  if (!perms?.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channel');
  if (!perms?.has(PermissionFlagsBits.SendMessages)) missing.push('Send Messages');
  if (!perms?.has(PermissionFlagsBits.EmbedLinks)) missing.push('Embed Links');
  return missing.join(', ');
}

// Everything that would make the setup pointless. Returns a list of problems in plain words (empty
// if it's fine). `name` turns a channel or role into words: /setup uses Discord mentions, the
// dashboard uses #names.
function findProblems(guild, me, choice, name = (x) => `${x}`) {
  const { verifyChannel, verifiedRole, modRole, honeypotChannel, logChannel, unverifiedRole, ageAlertChannel } = choice;
  const myTop = me.roles.highest;
  const problems = [];

  const roleProblem = (role, label) => {
    if (role.id === guild.id) return `${label} can't be @everyone.`;
    if (role.managed) return `${label} (${name(role)}) is managed by Discord or another bot, so I can't give it to anyone. Pick a normal role.`;
    if (role.comparePositionTo(myTop) >= 0) {
      return `${label} (${name(role)}) is above or level with my highest role (${name(myTop)}). Drag my role above it in Server Settings > Roles.`;
    }
    return null;
  };

  if (!verifyChannel) problems.push('Pick a verification channel.');
  if (!verifiedRole) problems.push('Pick a verified role.');
  if (!modRole) problems.push('Pick a mod/support role.');
  if (problems.length > 0) return problems;

  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    problems.push("I don't have the **Manage Roles** permission, so I can't give anyone the verified role.");
  }
  const verifiedProblem = roleProblem(verifiedRole, 'The verified role');
  if (verifiedProblem) problems.push(verifiedProblem);
  if (unverifiedRole) {
    const unverifiedProblem = roleProblem(unverifiedRole, 'The unverified role');
    if (unverifiedProblem) problems.push(unverifiedProblem);
    if (unverifiedRole.id === verifiedRole.id) problems.push("The verified and unverified roles can't be the same role.");
  }
  if (modRole.id === guild.id) problems.push("The mod role can't be @everyone.");

  const verifyMissing = missingToPost(verifyChannel, me);
  if (verifyMissing) problems.push(`I can't post in ${name(verifyChannel)}. I'm missing: ${verifyMissing}.`);

  if (honeypotChannel) {
    if (honeypotChannel.id === verifyChannel.id) problems.push("The honeypot can't be the verification channel: everyone would be trapped.");
    if (logChannel && honeypotChannel.id === logChannel.id) problems.push("The honeypot can't be the log channel.");
    const honeypotMissing = missingToPost(honeypotChannel, me);
    if (honeypotMissing) problems.push(`I can't post in ${name(honeypotChannel)}. I'm missing: ${honeypotMissing}.`);
    if (!me.permissions.has(PermissionFlagsBits.BanMembers)) {
      problems.push("The honeypot needs the **Ban Members** permission, which I don't have.");
    }
  }
  if (ageAlertChannel) {
    if (ageAlertChannel.id === verifyChannel.id) problems.push('The age alert channel should be a staff-only channel, not the verification channel.');
    const alertMissing = missingToPost(ageAlertChannel, me);
    if (alertMissing) problems.push(`I can't post in ${name(ageAlertChannel)}. I'm missing: ${alertMissing}.`);
  }
  if (logChannel) {
    const logMissing = missingToPost(logChannel, me);
    if (logMissing) problems.push(`I can't post in ${name(logChannel)}. I'm missing: ${logMissing}.`);
  }
  return problems;
}

// Saves the choice for this server and returns what's now saved
function saveSetup(guild, choice, userId) {
  const idOf = (x) => (x === undefined ? undefined : x === null ? null : x.id);
  const before = settings.getStored(guild.id);
  return settings.update(guild.id, {
    verifyChannelId: choice.verifyChannel.id,
    verifiedRoleId: choice.verifiedRole.id,
    modRoleId: choice.modRole.id,
    honeypotChannelId: idOf(choice.honeypotChannel),
    logChannelId: idOf(choice.logChannel),
    unverifiedRoleId: idOf(choice.unverifiedRole),
    ageAlertChannelId: idOf(choice.ageAlertChannel),
    askNickname: choice.askNickname === null ? undefined : choice.askNickname,
    setupAt: typeof before.setupAt === 'number' ? before.setupAt : Date.now(),
    setupBy: userId,
  });
}

// Posts the verify notice + button, and the honeypot warning. Returns { posted, failed } as lists
// of short descriptions. `name` as in findProblems.
async function postSetupMessages(choice, { verify = true, honeypot = true } = {}, name = (x) => `${x}`) {
  const posted = [];
  const failed = [];
  if (verify && choice.verifyChannel) {
    try {
      await choice.verifyChannel.send(buildNoticeMessage());
      await choice.verifyChannel.send(buildPanelMessage());
      posted.push(`the verify notice and button in ${name(choice.verifyChannel)}`);
    } catch (err) {
      console.error('[setup] Failed to post the verify panel:', err);
      failed.push(`the verify panel in ${name(choice.verifyChannel)}`);
    }
  }
  if (honeypot && choice.honeypotChannel) {
    try {
      await choice.honeypotChannel.send(honeypotWarning());
      posted.push(`the warning in ${name(choice.honeypotChannel)}`);
    } catch (err) {
      console.error('[setup] Failed to post the honeypot warning:', err);
      failed.push(`the warning in ${name(choice.honeypotChannel)}`);
    }
  }
  return { posted, failed };
}

module.exports = { TEXT_CHANNELS, honeypotWarning, missingToPost, findProblems, saveSetup, postSetupMessages };
