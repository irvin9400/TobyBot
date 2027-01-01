// commands/setup.js
// /setup: sets this bot up for the server it's run in. Run it once in each server.
//
// It saves the server's own roles and channels (so nothing is shared with any other server), then
// posts the "read before you verify" notice and the Verify panel in the verification channel, and
// the warning in the honeypot channel if you picked one.
//
// Running it again updates whatever you pass and posts the messages again. Options you leave out
// keep the value they already had.

const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const config = require('../config');
const settings = require('../utils/guildSettings');
// The checks and saving are shared with the web dashboard, so both follow the same rules
const { TEXT_CHANNELS, findProblems, saveSetup, postSetupMessages } = require('../utils/setupCore');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Set up verification, the mod role, the honeypot and logging for this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((opt) =>
      opt.setName('verify_channel').setDescription('Where the Verify button is posted').addChannelTypes(...TEXT_CHANNELS).setRequired(true))
    .addRoleOption((opt) =>
      opt.setName('verified_role').setDescription('Role given to members when they verify').setRequired(true))
    .addRoleOption((opt) =>
      opt.setName('mod_role').setDescription('Your mod/support role: can use mod commands and answer tickets').setRequired(true))
    .addChannelOption((opt) =>
      opt.setName('honeypot_channel').setDescription('Trap channel: anyone who posts in it is softbanned').addChannelTypes(...TEXT_CHANNELS).setRequired(false))
    .addChannelOption((opt) =>
      opt.setName('log_channel').setDescription('Where mod actions and honeypot catches are logged').addChannelTypes(...TEXT_CHANNELS).setRequired(false))
    .addRoleOption((opt) =>
      opt.setName('unverified_role').setDescription('Optional: role given to new members until they verify').setRequired(false))
    .addChannelOption((opt) =>
      opt.setName('age_alert_channel').setDescription('Where staff are alerted when someone says they are under 13 (default: log channel)').addChannelTypes(...TEXT_CHANNELS).setRequired(false))
    .addBooleanOption((opt) =>
      opt.setName('ask_nickname').setDescription('Ask "What would you like to be called?" when verifying, and set it as their nickname').setRequired(false)),

  async execute(interaction) {
    const { guild } = interaction;
    if (!guild) {
      return interaction.reply({ content: 'Run this in a server.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const verifyChannel = interaction.options.getChannel('verify_channel');
    const verifiedRole = interaction.options.getRole('verified_role');
    const modRole = interaction.options.getRole('mod_role');
    const honeypotChannel = interaction.options.getChannel('honeypot_channel');
    const logChannel = interaction.options.getChannel('log_channel');
    const unverifiedRole = interaction.options.getRole('unverified_role');
    const ageAlertChannel = interaction.options.getChannel('age_alert_channel');
    const askNickname = interaction.options.getBoolean('ask_nickname'); // null = keep what was there

    const me = guild.members.me || (await guild.members.fetchMe());
    const myTop = me.roles.highest;

    // ---- Things that would make setup pointless: stop before saving anything ----
    // (An option left out keeps what was saved before, so it's undefined here, not null)
    const choice = {
      verifyChannel,
      verifiedRole,
      modRole,
      honeypotChannel: honeypotChannel ?? undefined,
      logChannel: logChannel ?? undefined,
      unverifiedRole: unverifiedRole ?? undefined,
      ageAlertChannel: ageAlertChannel ?? undefined,
      askNickname,
    };
    const problems = findProblems(guild, me, choice);

    if (problems.length > 0) {
      return interaction.editReply({
        content: `**Nothing was changed.** Fix ${problems.length === 1 ? 'this' : 'these'} and run \`/setup\` again:\n` + problems.map((p) => `- ${p}`).join('\n'),
      });
    }

    // ---- Save, then post the messages ----
    const saved = saveSetup(guild, choice, interaction.user.id);
    const { posted, failed } = await postSetupMessages(choice);

    // ---- Tell them what's set, and anything worth knowing ----
    const mention = (id, kind) => (id ? (kind === 'role' ? `<@&${id}>` : `<#${id}>`) : '*not set*');
    const lines = [
      `✅ **${guild.name} is set up.**`,
      '',
      `**Verification channel:** ${mention(saved.verifyChannelId, 'channel')}`,
      `**Verified role:** ${mention(saved.verifiedRoleId, 'role')}`,
      `**Unverified role:** ${mention(settings.unverifiedRoleId(guild), 'role')}`,
      `**Mod/support role:** ${mention(saved.modRoleId, 'role')}`,
      `**Honeypot channel:** ${mention(saved.honeypotChannelId, 'channel')}`,
      `**Log channel:** ${mention(settings.modLogChannelId(guild), 'channel')}`,
      `**Under-13 alerts:** ${mention(settings.ageAlertChannelId(guild), 'channel')}${saved.ageAlertChannelId ? '' : ' *(the log channel)*'}`,
      `**Nickname question:** ${saved.askNickname ? 'On: new members are asked what they want to be called' : 'Off'}`,
    ];
    if (posted.length > 0) lines.push('', `Posted ${posted.join(', and ')}.`);
    if (failed.length > 0) lines.push('', `⚠️ I couldn't post ${failed.join(', or ')}. Check my permissions there and run \`/setup\` again.`);

    const notes = [];
    if (!settings.ageAlertChannelId(guild)) {
      notes.push("Nobody will be alerted when someone says they're under 13. Set `age_alert_channel` or `log_channel` to fix that.");
    }
    if (!settings.modLogChannelId(guild)) {
      notes.push('No log channel is set, so mod actions and honeypot catches in this server are not logged anywhere. Run `/setup` again with `log_channel` to fix that.');
    }
    if (saved.honeypotChannelId && modRole.comparePositionTo(myTop) >= 0) {
      notes.push(`The mod role is above my highest role. That's fine for mods, but I can only remove honeypot spammers whose roles are below ${myTop}.`);
    }
    if (config.verifyKickHours > 0) {
      notes.push(
        settings.unverifiedRoleId(guild)
          ? `Members who still have the unverified role ${config.verifyKickHours} hours after joining are kicked automatically.`
          : `Members who join from now on and don't verify within ${config.verifyKickHours} hours are kicked automatically. People who were already here are left alone.`
      );
    }
    if (saved.askNickname) {
      if (!me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
        notes.push("The nickname question is on, but I don't have **Manage Nicknames**, so I can't set anyone's nickname. Give my role that permission.");
      }
      notes.push("Members can change their nickname later themselves if they have Discord's **Change Nickname** permission (Server Settings > Roles > @everyone). I can't change the server owner's nickname, or anyone's whose top role is above mine.");
    }
    if (notes.length > 0) lines.push('', ...notes.map((n) => `- ${n}`));

    return interaction.editReply({ content: lines.join('\n').slice(0, 1950) });
  },
};