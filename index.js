"use strict";

require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require("discord.js");

const fs = require("fs");
const path = require("path");

// Timestamp every log line so health checks show what happened when.
const _origLog = console.log.bind(console);
const _origErr = console.error.bind(console);
const _stamp = () => new Date().toISOString().slice(11, 19);
console.log = (...a) => _origLog(`[${_stamp()}]`, ...a);
console.error = (...a) => _origErr(`[${_stamp()}]`, ...a);

const config = require("./config.json");

const TOKEN = process.env.DISCORD_TOKEN || "";
const CLIENT_ID = process.env.CLIENT_ID || "";
const GUILD_ID = process.env.GUILD_ID || config.guildId || "";

if (!TOKEN || TOKEN.includes("YOUR_")) {
  console.error("ERROR: DISCORD_TOKEN is missing in .env");
  process.exit(1);
}

const dataDir = path.join(__dirname, "data");
const ticketsFile = path.join(dataDir, "tickets.json");

/** channelId -> { channelId, userId, type, createdAt, closed, greeted, faqAsked } */
const tickets = new Map();

function loadTickets() {
  try {
    const raw = JSON.parse(fs.readFileSync(ticketsFile, "utf8"));
    for (const [id, t] of Object.entries(raw || {})) tickets.set(id, t);
  } catch {
    // first run — no saved tickets yet
  }
}

function saveTickets() {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(ticketsFile, JSON.stringify(Object.fromEntries(tickets), null, 2), "utf8");
  } catch (err) {
    console.error("Could not save tickets:", err.message);
  }
}

const PID_FILE = path.join(__dirname, "bot.pid");
function acquirePidLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const old = Number(String(fs.readFileSync(PID_FILE, "utf8")).trim());
      if (old && old !== process.pid) {
        try {
          process.kill(old, 0);
          console.error(`[pid] another bot instance is already running (pid ${old}). exiting.`);
          process.exit(0);
        } catch {
          // stale pid, continue
        }
      }
    }
  } catch {}
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch {}
  const cleanup = () => {
    try {
      if (fs.existsSync(PID_FILE) && String(fs.readFileSync(PID_FILE, "utf8")).trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
    } catch {}
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });
}
acquirePidLock();

loadTickets();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessageReactions
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User]
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function isStaff(member) {
  if (!member) return false;
  // Server owner always counts as staff.
  if (member.guild && member.id === member.guild.ownerId) return true;
  if (config.ownerIds && Array.isArray(config.ownerIds) && config.ownerIds.map(String).includes(String(member.id))) {
    return true;
  }
  const perms = member.permissions;
  if (typeof perms?.has === "function") {
    const bits = [
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.ModerateMembers
    ];
    if (bits.some((b) => perms.has(b))) return true;
  }
  if (config.staffRoleId && member.roles?.cache?.has(config.staffRoleId)) return true;
  if (Array.isArray(config.staffRoleIds) && member.roles?.cache?.some((r) => config.staffRoleIds.map(String).includes(String(r.id)))) {
    return true;
  }
  // Fallback: any role named like staff/mod/owner/admin (common on new servers).
  if (member.roles?.cache?.some((r) => /\b(staff|mod|moderator|admin|owner|developer|dev)\b/i.test(r.name || ""))) {
    return true;
  }
  return false;
}

function staffMention() {
  return config.staffRoleId ? `<@&${config.staffRoleId}>` : "Staff";
}

function safeChannelName(name) {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20) || "user";
}

function findOpenTicketFor(userId) {
  for (const t of tickets.values()) {
    if (t.userId === userId && !t.closed) return t;
  }
  return null;
}

function getTicket(channelId) {
  const t = tickets.get(channelId);
  if (t) return t;
  // Fallback for tickets created before a restart / not in the save file.
  if (typeof channelId === "string" && tickets.has(channelId)) return tickets.get(channelId);
  return null;
}

function getTicketState(ticket) {
  if (!ticket) return "none";
  if (ticket.closed) return "closed";
  if (ticket.closing) return "closing";
  return "open";
}

function isTicketOpen(ticket) {
  return getTicketState(ticket) === "open";
}

function ensureTicketMemory(ticket) {
  if (!ticket) return;
  if (!Array.isArray(ticket.memoryLog)) ticket.memoryLog = [];
  if (typeof ticket.memorySummary !== "string") ticket.memorySummary = "";
  if (typeof ticket.turnCount !== "number") ticket.turnCount = 0;
}

function pushTicketMemory(ticket, role, text) {
  ensureTicketMemory(ticket);
  const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 280);
  if (!clean) return;
  ticket.memoryLog.push({ role, text: clean, at: Date.now() });
  if (ticket.memoryLog.length > 12) ticket.memoryLog = ticket.memoryLog.slice(-12);
  ticket.turnCount = (ticket.turnCount || 0) + 1;
  const tail = ticket.memoryLog.slice(-6).map((m) => `${m.role}: ${m.text}`).join(" | ");
  ticket.memorySummary = tail.slice(0, 1200);
  ticket.updatedAt = new Date().toISOString();
}

function memoryContextForTicket(ticket) {
  ensureTicketMemory(ticket);
  if (!ticket.memorySummary && !ticket.lastIntent) return "";
  const bits = [];
  if (ticket.lastIntent) bits.push(`Last detected intent: ${ticket.lastIntent}.`);
  if (ticket.lastUserText) bits.push(`Latest user request: ${String(ticket.lastUserText).slice(0, 240)}.`);
  if (ticket.memorySummary) bits.push(`Conversation memory: ${ticket.memorySummary}`);
  return bits.join("\n");
}

function isTicketChannel(channel) {
  if (!channel || !channel.isTextBased?.()) return false;
  if (tickets.has(channel.id)) return true;
  if (channel.name && /^ticket-[a-z0-9-]+/.test(channel.name)) return true;
  return false;
}

async function sendLog(guild, title, color, fields) {
  if (!guild || !config.logChannelId) return;
  try {
    const ch = await guild.channels.fetch(config.logChannelId).catch(() => null);
    if (!ch || !ch.isTextBased()) return;
    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(title)
      .addFields(fields)
      .setTimestamp();
    await ch.send({ embeds: [embed] });
  } catch (err) {
    console.error("Log failed:", err.message);
  }
}

/* ------------------------------------------------------------------ */
/* Announcements / user notices with an invite back to the server      */
/* ------------------------------------------------------------------ */

const inviteCache = new Map(); // guildId -> { url, at }
async function getServerInvite(guild) {
  if (!guild) return null;
  if (config.inviteUrl) return config.inviteUrl;
  const cached = inviteCache.get(guild.id);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.url;
  try {
    if (guild.vanityURLCode) {
      const url = `https://discord.gg/${guild.vanityURLCode}`;
      inviteCache.set(guild.id, { url, at: Date.now() });
      return url;
    }
    const invites = await guild.invites.fetch().catch(() => null);
    const usable = invites
      ? [...invites.values()].find((i) => !i.maxUses || i.uses < i.maxUses)
      : null;
    if (usable) {
      const url = `https://discord.gg/${usable.code}`;
      inviteCache.set(guild.id, { url, at: Date.now() });
      return url;
    }
    const target =
      guild.systemChannel ||
      guild.channels.cache.find((c) => c.isTextBased?.() && c.permissionsFor?.(guild.members.me)?.has(PermissionFlagsBits.CreateInvite));
    if (target) {
      const created = await target.createInvite({ maxAge: 0, maxUses: 0, reason: "Nexus Support invite link" }).catch(() => null);
      if (created) {
        const url = `https://discord.gg/${created.code}`;
        inviteCache.set(guild.id, { url, at: Date.now() });
        return url;
      }
    }
  } catch (err) {
    console.error("[invite] could not get invite:", err.message);
  }
  return null;
}

function inviteComponents(url, label = "Rejoin Server") {
  if (!url) return [];
  try {
    return [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url)
      )
    ];
  } catch {
    return [];
  }
}

/** Send a personal notice (DM) to a user with an invite back to the server. */
async function sendUserNotice(guild, userLike, { title, description, color = 0x7c3aed, fields = [], withInvite = true }) {
  const user = userLike?.user || userLike;
  if (!user || !user.id || user.bot) return false;
  const invite = withInvite ? await getServerInvite(guild) : null;
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(
      `${description}${invite ? `\n\n**Invite back to ${guild?.name || "the server"}:** ${invite}` : ""}`
    )
    .addFields(fields)
    .setFooter({ text: "Nexus Support" })
    .setTimestamp();
  const payload = { embeds: [embed], components: inviteComponents(invite) };
  try {
    await user.send(payload);
    return true;
  } catch (err) {
    console.log(`[notice] DM closed for ${user.tag || user.id}: ${err.message}`);
    return false;
  }
}

/** Post a public announcement into the configured announcements channel. */
async function postAnnouncement(guild, { title, description, color = 0x7c3aed, fields = [] }) {
  if (!guild || !config.channels?.announcements) return null;
  const ch = await guild.channels.fetch(config.channels.announcements).catch(() => null);
  if (!ch || !ch.isTextBased()) return null;
  const me = guild.members.me;
  const perms = me ? ch.permissionsFor(me) : null;
  if (perms && !perms.has(PermissionFlagsBits.SendMessages)) return null;
  const invite = await getServerInvite(guild);
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(`${description}${invite ? `\n\n**Invite:** ${invite}` : ""}`)
    .addFields(fields)
    .setFooter({ text: "Nexus Support" })
    .setTimestamp();
  return ch.send({ embeds: [embed], components: inviteComponents(invite) }).catch((err) => {
    console.error("[announcement] post failed:", err.message);
    return null;
  });
}

/* ------------------------------------------------------------------ */
/* Ticket channel                                                      */
/* ------------------------------------------------------------------ */

async function getOrCreateCategory(guild) {
  let category = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildCategory && c.name === config.ticketCategoryName
  );
  if (!category) {
    category = await guild.channels.create({
      name: config.ticketCategoryName,
      type: ChannelType.GuildCategory
    });
  }
  return category;
}

/** Posts the "🎫 Ticket Created" card with the 🔒 Close Ticket button.
 *  Reused when a user is added back to an existing ticket. */
async function postTicketCreatedCard(channel, user, opts = {}) {
  if (!channel || !user) return null;
  const welcome = new EmbedBuilder()
    .setColor(0x7c3aed)
    .setTitle("🎫 Ticket Created")
    .setDescription(
      `Hello ${user.toString()}! A staff member will be with you shortly.\n\nDescribe your issue in detail — I'm the **ticket assistant** and I'll answer common questions automatically.\n\n**Available commands:**\n• \`/faq\` — View frequently asked questions\n• \`/ticket close\` — Close this ticket`
    )
    .addFields(
      { name: "Status", value: "🟢 Open", inline: true },
      { name: "Created", value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true }
    )
    .setFooter({ text: "Nexus Support · automated ticket assistant" })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("close_ticket")
      .setLabel("Close Ticket")
      .setStyle(ButtonStyle.Danger)
      .setEmoji("🔒")
  );

  return channel
    .send({
      content: opts.pingStaff ? `${user.toString()} ${staffMention()}` : `${user.toString()}`,
      allowedMentions: { users: [user.id], roles: [], parse: [] },
      embeds: [welcome],
      components: [row]
    })
    .catch((err) => {
      console.error(`[ticket] could not post Ticket Created card in ${channel.name || channel.id}:`, err.message);
      return null;
    });
}

async function createTicketChannel(guild, user) {
  const category = await getOrCreateCategory(guild);
  const channelName = `ticket-${safeChannelName(user.username)}-${Date.now().toString().slice(-4)}`;

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles
      ]
    },
    {
      id: client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels
      ]
    }
  ];
  if (config.staffRoleId && guild.roles.cache.has(config.staffRoleId)) {
    overwrites.push({
      id: config.staffRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.AttachFiles
      ]
    });
  }

  const channel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    parent: category.id,
    permissionOverwrites: overwrites,
    topic: `Support ticket for ${user.tag} (${user.id})`
  });

  const ticket = {
    channelId: channel.id,
    userId: user.id,
    createdAt: new Date().toISOString(),
    closed: false,
    greeted: false,
    faqAsked: false
  };
  tickets.set(channel.id, ticket);
  saveTickets();

  await postTicketCreatedCard(channel, user, { pingStaff: true });

  // Announce ticket open (public + owner DM with invite back).
  await sendUserNotice(guild, user, {
    title: "🎫 Your Ticket Was Opened",
    description: `Your support ticket <#${channel.id}> is open in **${guild.name}**. Describe your issue there and the assistant will help right away.`,
    color: 0x22c55e,
    withInvite: false
  }).catch(() => {});

  // The AI assistant greets the user right away; staff replies pause it.
  scheduleAiReply(channel, ticket, { opened: true });

  await sendLog(guild, "📋 Ticket Opened", 0x22c55e, [
    { name: "User", value: `${user.tag} (${user.id})`, inline: true },
    { name: "Channel", value: `<#${channel.id}>`, inline: true }
  ]);

  return channel;
}

function fmtTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function fmtDay(date) {
  const d = date instanceof Date ? date : new Date(date);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n) => String(n).padStart(2, "0");
  return `${months[d.getUTCMonth()]} ${pad(d.getUTCDate())}, ${d.getUTCFullYear()}`;
}

function fmtDuration(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

/* ------------------------------------------------------------------ */
/* Added-user history recap                                            */
/* ------------------------------------------------------------------ */
// An added ticket member has ReadMessageHistory denied, so they cannot
// scroll back at all. To let them see what THEY were talking about —
// without exposing staff/mod conversation — we collect only their own
// messages plus the bot's plain AI replies and post/DM them a recap.
const RECAP_FETCH_LIMIT = 400;
const RECAP_KEEP_LINES = 40;
const RECAP_DESCRIPTION_BUDGET = 3600;

async function collectRecapMessages(channel, userId) {
  const kept = [];
  let before;
  let scanned = 0;
  while (scanned < RECAP_FETCH_LIMIT) {
    const batch = await channel.messages
      .fetch({ limit: 100, ...(before ? { before } : {}) })
      .catch(() => null);
    if (!batch || batch.size === 0) break;
    for (const msg of batch.values()) {
      const fromAuthor = msg.author?.id === userId;
      const fromBot = msg.author?.id === client.user?.id && !(msg.embeds && msg.embeds.length);
      if (fromAuthor || fromBot) kept.push(msg);
    }
    scanned += batch.size;
    if (batch.size < 100) break;
    const oldest = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp)[0];
    if (!oldest) break;
    before = oldest.id;
  }
  return kept.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

function formatRecapLine(msg, userId) {
  const body = String(msg.content || "").trim().replace(/\s+/g, " ").slice(0, 240);
  if (!body) return null;
  const when = `${fmtDay(msg.createdTimestamp)} ${fmtTime(msg.createdTimestamp).slice(0, 5)}`;
  const who = msg.author?.id === userId ? msg.author.username : "Nexus AI";
  return `\`${when}\` **${who}:** ${body}`;
}

/** Post a recap of the user's own ticket conversation + DM it. Staff talk is never included. */
async function sendHistoryRecap(channel, member) {
  if (!channel || !member || !member.id) return;
  const name = member.displayName || member.user?.username || member.username || "there";
  const msgs = await collectRecapMessages(channel, member.id).catch(() => []);
  const lines = msgs.map((m) => formatRecapLine(m, member.id)).filter(Boolean);
  const keptLines = [];
  let total = 0;
  let omitted = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + 1;
    if (total + cost > RECAP_DESCRIPTION_BUDGET || keptLines.length >= RECAP_KEEP_LINES) {
      omitted = i + 1;
      break;
    }
    keptLines.unshift(lines[i]);
    total += cost;
  }
  const body = keptLines.length
    ? `${omitted ? `*(${omitted} earlier message${omitted === 1 ? "" : "s"} not shown)*\n` : ""}${keptLines.join("\n")}`
    : "*No messages from this user in this ticket yet.*";
  const embed = new EmbedBuilder()
    .setColor(0x7c3aed)
    .setTitle(`↩️ ${name} was added — their side of the ticket`)
    .setDescription(body.slice(0, 4096))
    .setFooter({ text: `Only ${name}'s messages and Nexus AI replies are shown — staff talk stays hidden` })
    .setTimestamp();
  await channel
    .send({ content: `<@${member.id}> here's what you were talking about — staff chat stays hidden.`, embeds: [embed] })
    .catch(() => {});
  // Show the Ticket Created card (with 🔒 Close Ticket) again to the person added back.
  await postTicketCreatedCard(channel, member.user || member, { pingStaff: false });
  const dmText = `📋 Your messages in #${channel.name}${channel.guild?.name ? ` (${channel.guild.name})` : ""}:\n\n${keptLines.length ? keptLines.join("\n") : "No messages from you in this ticket yet."}`;
  await member.send({ content: dmText.slice(0, 1950) }).catch(() => {});
}

async function saveTranscript(guild, channel, closedBy, ticket) {
  if (!config.transcriptChannelId) return;
  try {
    const ch = await guild.channels.fetch(config.transcriptChannelId).catch(() => null);
    if (!ch || !ch.isTextBased()) return;

    const messages = await channel.messages.fetch({ limit: 100 });
    const sorted = [...messages.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    const textMsgs = sorted.filter((m) => (m.content || "").trim() || m.attachments.size > 0);

    const ownerId = ticket?.userId || null;
    const owner = ownerId ? await guild.members.fetch(ownerId).catch(() => null) : null;
    const opener = owner ? `${owner.user.tag} (${owner.id})` : ownerId ? `<@${ownerId}>` : "unknown";
    const openedAt = textMsgs[0]?.createdAt || ticket?.createdAt || new Date();
    const closedAt = new Date();
    const duration = fmtDuration(closedAt.getTime() - new Date(openedAt).getTime());
    const line = "─".repeat(46);

    let transcript = "";
    transcript += `# 🎫 Ticket Transcript — #${channel.name}\n\n`;
    transcript += `| Field | Details |\n`;
    transcript += `| --- | --- |\n`;
    transcript += `| **Server** | ${guild.name} |\n`;
    transcript += `| **Ticket** | #${channel.name} (${channel.id}) |\n`;
    transcript += `| **Opened by** | ${opener} |\n`;
    transcript += `| **Opened** | ${fmtDay(openedAt)} · ${fmtTime(openedAt)} |\n`;
    transcript += `| **Closed by** | ${closedBy ? `${closedBy.tag} (${closedBy.id})` : "unknown"} |\n`;
    transcript += `| **Closed** | ${fmtDay(closedAt)} · ${fmtTime(closedAt)} |\n`;
    transcript += `| **Duration** | ${duration} |\n`;
    transcript += `| **Messages** | ${textMsgs.length} |\n\n`;
    transcript += `${line}\n\n`;

    let lastDay = null;
    let n = 0;
    for (const msg of textMsgs) {
      n++;
      const day = fmtDay(msg.createdAt);
      if (day !== lastDay) {
        transcript += `## 📅 ${day}\n\n`;
        lastDay = day;
      }

      const isBot = msg.author.id === client.user.id;
      const member = msg.member || (await guild.members.fetch(msg.author.id).catch(() => null));
      const isStaffMsg = !isBot && isStaff(member);
      const role = isBot ? "🤖 Assistant" : isStaffMsg ? "🛡️ Staff" : "👤 User";
      const body = (msg.content || "").trim() || "*(no text)*";
      const time = fmtTime(msg.createdAt).slice(11, 16);

      transcript += `### ${role} · ${msg.author.tag}\n`;
      transcript += `\`${time}\` · \`${msg.author.id}\`\n\n`;
      for (const bodyLine of body.split("\n")) {
        transcript += `> ${bodyLine}\n`;
      }
      transcript += "\n";

      for (const att of msg.attachments.values()) {
        const kind = /^image\//.test(att.contentType || "") ? "🖼️ Image" : "📎 File";
        transcript += `**${kind}:** [${att.name}](${att.url}) (${Math.round((att.size || 0) / 1024)} KB)\n\n`;
      }
      for (const emb of msg.embeds || []) {
        if (isBot && msg.components.length > 0) continue;
        const title = emb.title || emb.description || "embed";
        transcript += `**📋 Embed:** ${String(title).replace(/\n/g, " ").slice(0, 140)}\n\n`;
      }

      if (n < textMsgs.length) transcript += `${line}\n\n`;
    }

    if (textMsgs.length === 0) transcript += "*No messages were sent in this ticket.*\n";

    transcript += `\n${line}\n*Transcript generated by ${client.user.tag} · ${fmtTime(closedAt)}*\n`;

    const summary = new EmbedBuilder()
      .setColor(0x7c3aed)
      .setTitle(`📄 Transcript · #${channel.name}`)
      .setDescription(
        `Ticket closed and archived.\n\n**Opened by:** ${owner ? owner.user.toString() : `<@${ownerId}>`}\n**Closed by:** ${closedBy ? closedBy.toString() : "unknown"}\n**Duration:** ${duration}\n**Messages:** ${textMsgs.length}`
      )
      .setFooter({ text: "Nexus Support · transcript attached below" })
      .setTimestamp();

    await ch.send({
      content: `📄 Transcript for ticket <#${channel.id}> (\`#${channel.name}\`)`,
      embeds: [summary],
      files: [{ attachment: Buffer.from(transcript, "utf8"), name: `transcript-${channel.name}.md` }]
    });
  } catch (err) {
    console.error("Transcript failed:", err.message);
  }
}

/* ------------------------------------------------------------------ */
/* Nexus message cleanup (🗑️ reaction / ticket close)                 */
/* ------------------------------------------------------------------ */

const CLEANUP_EMOJI = "🗑️";

/** userId -> timestamp of the last auto-mod mute, so "unmute him" knows who. */
const recentMutes = new Map();

/** True for the support panel card that holds the 🎫 Open Ticket button. */
function isTicketPanelMessage(m) {
  const rows = m?.components || [];
  for (const row of rows) {
    for (const c of row?.components || []) {
      if (c?.customId === "open_ticket") return true;
    }
  }
  return false;
}

/** Build the "🎫 Support Tickets" panel embed + Open Ticket button row. */
function buildTicketPanel() {
  const embed = new EmbedBuilder()
    .setColor(0x7c3aed)
    .setTitle(config.panel?.title || "🎫 Support Tickets")
    .setDescription(
      config.panel?.description ||
        "Need help? Click the button below to open a support ticket."
    )
    .addFields({
      name: "How it works",
      value:
        "1. Click **🎫 Open Ticket** below\n2. A private channel is created for you\n3. Describe your issue — the assistant answers FAQs instantly\n4. A staff member replies shortly",
      inline: false
    })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("open_ticket")
      .setLabel("Open Ticket")
      .setStyle(ButtonStyle.Primary)
      .setEmoji("🎫")
  );

  return { embeds: [embed], components: [row] };
}

/** Post the ticket panel into a channel. Returns the sent message or null. */
async function postTicketPanel(channel) {
  if (!channel || typeof channel.send !== "function") return null;
  return channel.send(buildTicketPanel()).catch((err) => {
    console.error(`[panel] could not post panel in ${channel.name || channel.id}:`, err.message);
    return null;
  });
}

async function addCleanupReaction(msg) {
  if (!msg || !msg.react) return;
  await msg.react(CLEANUP_EMOJI).catch(() => {});
}

/** Bot command confirmations vanish on their own after a few seconds. */
const COMMAND_REPLY_TTL_MS = 8000;
function autoDeleteReply(msg, ms = COMMAND_REPLY_TTL_MS) {
  if (!msg || typeof msg.delete !== "function") return msg;
  setTimeout(() => {
    msg.delete().catch(() => {});
  }, ms);
  return msg;
}

async function deleteNexusMessages(channel) {
  if (!client.user || !channel || typeof channel.messages?.fetch !== "function") return 0;
  const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!fetched) return 0;
  const own = [...fetched.values()].filter(
    (m) =>
      m.author &&
      m.author.id === client.user.id &&
      // Never wipe the ticket panel (the "Open Ticket" card) — it's the panel users need.
      !isTicketPanelMessage(m)
  );
  if (own.length === 0) return 0;
  let removed = 0;
  // Messages newer than 14 days can be bulk-deleted; older ones go one by one.
  const cutoff = Date.now() - 13.5 * 24 * 60 * 60 * 1000;
  const fresh = own.filter((m) => m.createdTimestamp > cutoff);
  const old = own.filter((m) => m.createdTimestamp <= cutoff);
  if (fresh.length >= 2 && typeof channel.bulkDelete === "function") {
    const done = await channel.bulkDelete(fresh, true).catch(() => null);
    if (done) removed += done.size;
  } else {
    for (const m of fresh) {
      const ok = await m.delete().then(() => true).catch(() => false);
      if (ok) removed++;
    }
  }
  for (const m of old) {
    const ok = await m.delete().then(() => true).catch(() => false);
    if (ok) removed++;
  }
  console.log(`[cleanup] ${channel.name}: deleted ${removed} Nexus message(s)`);
  return removed;
}

async function handleCleanupReaction(reaction, user) {
  try {
    if (!client.user || user.id === client.user.id) return;
    const emoji = reaction.emoji?.name || reaction.emoji?.toString?.() || "";
    if (emoji !== CLEANUP_EMOJI) return;
    if (reaction.partial) await reaction.fetch().catch(() => {});
    const message = reaction.message?.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
    if (!message || !message.guild) return;
    // Only on Nexus's own messages.
    if (!message.author || message.author.id !== client.user.id) return;
    const channel = message.channel;
    const member = await message.guild.members.fetch(user.id).catch(() => null);
    const ticket = getTicket(channel.id);
    const isTicketOwner = ticket && ticket.userId && String(ticket.userId) === String(user.id);
    const allowed = isStaff(member) || String(message.guild.ownerId) === String(user.id) || isTicketOwner;
    if (!allowed) {
      console.log(`[cleanup] ${channel.name}: ${user.tag} reacted but isn't allowed to clear Nexus messages`);
      return;
    }
    const removed = await deleteNexusMessages(channel);
    console.log(`[cleanup] ${channel.name}: ${user.tag} reacted ${CLEANUP_EMOJI} — cleared ${removed} Nexus message(s)`);
  } catch (err) {
    console.error("[cleanup] reaction handler failed:", err.message);
  }
}

async function closeTicket(guild, channel, closer, ticket) {
  const state = getTicketState(ticket);
  if (state === "closed" || state === "closing") return;
  ticket.closing = true;
  ticket.closingAt = Date.now();
  ticket.closedBy = closer?.id || null;
  clearAiTimer(channel.id);
  saveTickets();

  const embed = new EmbedBuilder()
    .setColor(0xef4444)
    .setTitle("🔒 Ticket Closed")
    .setDescription(`This ticket has been closed by ${closer.toString()}.`)
    .setTimestamp();

  try {
    await withTimeout(channel.send({ embeds: [embed] }).catch(() => null), 10000, "close notice");
    await withTimeout(saveTranscript(guild, channel, closer, ticket).catch((err) => {
      console.error("[ticket] transcript failed:", err.message);
    }), 30000, "save transcript");
    await withTimeout(deleteNexusMessages(channel).catch((err) => {
      console.error("[ticket] cleanup failed:", err.message);
    }), 15000, "delete bot messages");
    await withTimeout(sendLog(guild, "📋 Ticket Closed", 0xef4444, [
      { name: "Closed by", value: `${closer.tag} (${closer.id})`, inline: true },
      { name: "Channel", value: `#${channel.name}`, inline: true },
      { name: "Owner", value: `<@${ticket.userId}>`, inline: true }
    ]).catch(() => {}), 10000, "close log");
  } catch (err) {
    console.error("[ticket] close flow error (continuing):", err.message);
  } finally {
    ticket.closed = true;
    ticket.closedAt = new Date().toISOString();
    ticket.closing = false;
    saveTickets();
  }

  // Announce ticket closed (public + owner DM with invite back).
  const ownerUser = ticket.userId ? await client.users.fetch(ticket.userId).catch(() => null) : null;
  if (ownerUser) {
    await sendUserNotice(guild, ownerUser, {
      title: "🔒 Your Ticket Was Closed",
      description: `Your ticket **#${channel.name}** in **${guild.name}** has been closed by ${closer.toString()}. A transcript was saved. Need help again? Open a new ticket anytime.`,
      color: 0xef4444,
      withInvite: false
    }).catch(() => {});
  }

  setTimeout(async () => {
    try {
      await channel.delete();
    } catch (err) {
      console.error("Failed to delete ticket channel:", err.message);
    }
    tickets.delete(channel.id);
    saveTickets();
  }, 5000);
}

/* ------------------------------------------------------------------ */
/* FAQ auto-responder                                                  */
/* ------------------------------------------------------------------ */

const STOP_WORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "your", "with", "this", "that", "have", "has",
  "can", "could", "would", "should", "what", "when", "how", "why", "who", "where", "does", "did",
  "i", "im", "a", "an", "to", "of", "in", "on", "is", "it", "my", "me", "we", "do", "any", "get", "please", "help"
]);

function tokens(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

function knowledgeBase() {
  return [...(config.guides || []), ...(config.faq || [])];
}

function matchFaq(text) {
  const msg = String(text || "").toLowerCase();
  const msgTokens = new Set(tokens(msg));
  let best = null;
  let bestScore = 0;
  for (const item of knowledgeBase()) {
    let score = 0;
    for (const phrase of item.keywords || []) {
      if (phrase.includes(" ") ? msg.includes(phrase.toLowerCase()) : msgTokens.has(phrase.toLowerCase())) {
        score += 3;
      }
    }
    const qTokens = tokens(item.question);
    for (const w of qTokens) if (msgTokens.has(w)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best && bestScore >= 3 ? best : null;
}

/* ------------------------------------------------------------------ */
/* AI ticket assistant                                                 */
/* ------------------------------------------------------------------ */

const aiCfg = {
  enabled: true,
  responseDelaySeconds: 5,
  staffTimeoutSeconds: 180,
  historyMessages: 24,
  maxReplyChars: 2200,
  maxTokens: 1200,
  smartRefine: true,
  persona: "Nexus Assistant",
  ...(config.ai || {})
};

// Human-readable channel map so the assistant can point users to the right place.
const CHANNEL_LABELS = {
  ticketPanel: "ticket-panel",
  scripts: "key (scripts)",
  key: "key",
  howToGetKey: "how-to-get-key",
  status: "status",
  chat: "chat",
  announcements: "announcements"
};

function channelMention(id) {
  return id ? `<#${id}>` : "";
}

function buildChannelGuide() {
  const ch = config.channels || {};
  const rows = [];
  const add = (key, purpose) => {
    if (ch[key]) rows.push(`- ${CHANNEL_LABELS[key] || key}: ${channelMention(ch[key])} — ${purpose}`);
  };
  // Scripts + keys are handed out ONLY from the key channel. Never point users at announcements.
  add("key", "THE place for scripts + keys: click **Get Loadstring** → click **Get key** → complete the steps → copy the key → **Redeem Key** on the LuaProtect panel. Scripts are NEVER posted in announcements.");
  add("howToGetKey", "step-by-step guide to getting the script and the key.");
  if (ch.scripts && ch.scripts !== ch.key) add("scripts", "same flow as the key channel — scripts come from the panel there, never from announcements.");
  add("status", "script status / maintenance / patched notices. Check here when a script or key suddenly stops working.");
  add("announcements", "server news / announcements only — scripts are NOT posted here, never send anyone here for a script.");
  add("chat", "general chat — for quick questions and asking staff to post a missing script.");
  add("ticketPanel", "the Open Ticket button panel; users open tickets from here.");
  return rows.length
    ? rows.join("\n")
    : "(channels not configured — tell users to check the scripts and key channels)";
}

// Keyless AI gateways (same pool the Nexus app uses), ordered by quality.
// "tier 1" models are raced in parallel first — the strongest/fastest wins;
// if none answers, tier 2 and then the last-resort queue are tried.
const AI_ENDPOINTS = [
  { tier: 1, url: "https://vireonix.ai/v1/chat/completions", model: "gpt-oss-120b" },
  { tier: 1, url: "https://vireonix.ai/v1/chat/completions", model: "llama-3.3-70b" },
  { tier: 1, url: "https://ai-gateway.kilo.ai/api/v1/chat/completions", model: "kilo-auto/free" },
  { tier: 1, url: "https://vireonix.ai/v1/chat/completions", model: "auto" },
  { tier: 2, url: "https://flm.stonech.at/v1/chat/completions", model: "auto" },
  { tier: 2, url: "https://api.free.ai/v1/chat/completions", model: "mistral" },
  { tier: 2, url: "https://api.apisfreellm.com/v1/chat/completions", model: "free-ai" },
  { tier: 2, url: "https://api.apiaifree.com/v1/chat/completions", model: "free-ai" },
  { tier: 2, url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "gpt-oss-20b" },
  { tier: 3, url: "https://text.pollinations.ai/openai", model: "openai-fast" },
  { tier: 3, url: "https://text.pollinations.ai/openai", model: "openai" }
];

// url|model -> timestamp until which that model is benched after an error.
const aiBench = new Map();
const AI_BENCH_MS = 60 * 1000;
const aiKey = (ep) => `${ep.url}|${ep.model}`;
const aiUsable = (ep) => (aiBench.get(aiKey(ep)) || 0) <= Date.now();

const aiTimers = new Map(); // channelId -> timeout handle

function clearAiTimer(channelId) {
  const t = aiTimers.get(channelId);
  if (t) {
    clearTimeout(t);
    aiTimers.delete(channelId);
  }
}

function scheduleAiReply(channel, ticket, opts = {}) {
  if (!aiCfg.enabled) return;
  const fresh = tickets.get(channel.id) || ticket;
  if (!isTicketOpen(fresh)) return;
  clearAiTimer(channel.id);
  const delayMs = opts.opened
    ? 1200
    : opts.takeover
      ? 800
      : opts.escalated
        ? Math.max(5, aiCfg.staffTimeoutSeconds) * 1000
        : aiCfg.responseDelaySeconds * 1000;
  const runOpts = { ...opts, scheduledAt: Date.now() };
  const timer = setTimeout(() => {
    aiTimers.delete(channel.id);
    runAiReply(channel, ticket, runOpts).catch((err) => console.error("AI reply failed:", err));
  }, delayMs);
  aiTimers.set(channel.id, timer);
  console.log(
    `[ai] ${channel.name}: scheduled ${
      opts.opened ? "greeting" : opts.takeover ? "takeover reply" : opts.escalated ? "escalation reply" : "reply"
    } in ${Math.round(delayMs / 1000)}s`
  );
}

function collectImageUrls(message) {
  if (!message || !message.attachments) return [];
  const out = [];
  for (const att of message.attachments.values()) {
    const type = String(att.contentType || "");
    const name = String(att.name || "");
    if (/^image\//i.test(type) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) {
      if (att.url) out.push(att.url);
    }
  }
  return out.slice(0, 4);
}

function withImageParts(text, urls) {
  if (!urls || urls.length === 0) return text;
  const parts = [{ type: "text", text: text || "(image attached)" }];
  for (const url of urls) parts.push({ type: "image_url", image_url: { url } });
  return parts;
}

/** Download Discord attachments and turn them into base64 data URLs for vision models. */
async function toImageDataUrls(message) {
  const urls = collectImageUrls(message);
  const out = [];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const type = (res.headers.get("content-type") || "image/png").split(";")[0].trim();
      if (!/^image\//i.test(type)) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > 8 * 1024 * 1024) continue;
      out.push(`data:${type};base64,${buf.toString("base64")}`);
    } catch {
      // skip this attachment
    }
  }
  return out;
}

function stripImageParts(messages) {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const texts = m.content.filter((p) => p.type === "text").map((p) => p.text);
    const imgs = m.content.filter((p) => p.type === "image_url").length;
    return {
      ...m,
      content: `${texts.join(" ")}${imgs ? ` [${imgs} image${imgs > 1 ? "s" : ""} attached — could not be viewed]` : ""}`
    };
  });
}

/* Keyless vision models (Particle / NVIDIA VL / Omni / OpenRouter). */
const VISION_ENDPOINTS = [
  { url: "https://ai-gateway.kilo.ai/api/v1/chat/completions", model: "particle-ai/particle-1:free" },
  { url: "https://ai-gateway.kilo.ai/api/v1/chat/completions", model: "nvidia/nemotron-3.5-super-vl:free" },
  { url: "https://ai-gateway.kilo.ai/api/v1/chat/completions", model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free" },
  { url: "https://ai-gateway.kilo.ai/api/v1/chat/completions", model: "openrouter/free" }
];

function parseGatewayText(text) {
  let out = "";
  try {
    const json = JSON.parse(text);
    out = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? json?.message?.content ?? "";
  } catch {
    out = text;
  }
  if (typeof out !== "string") return "";
  return out.replace(/^\s+|\s+$/g, "");
}

async function callVisionModels(messages, maxTokens) {
  // Fire all vision models at once; whichever answers first wins (max 15s total).
  // One slow/dead provider can no longer hold the whole reply hostage.
  return await new Promise((resolve) => {
    let pending = VISION_ENDPOINTS.length;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    for (const ep of VISION_ENDPOINTS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      fetch(ep.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ep.model,
          messages,
          max_tokens: Math.min(maxTokens || 700, 900),
          temperature: 0.3,
          stream: false
        }),
        signal: controller.signal
      })
        .then(async (res) => {
          if (!res.ok) return null;
          const clean = parseGatewayText(await res.text());
          return clean.length >= 2 ? clean : null;
        })
        .then((clean) => {
          if (clean) {
            console.log(`[vision] answered with ${ep.model}`);
            finish(clean);
          } else if (--pending === 0) {
            finish(null);
          }
        })
        .catch(() => {
          if (--pending === 0) finish(null);
        })
        .finally(() => clearTimeout(timer));
    }
  });
}

/* Local OCR fallback (tesseract.js) when no vision model answers. */
let ocrWorkerPromise = null;
let ocrQueue = Promise.resolve();

async function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      const { createWorker } = require("tesseract.js");
      return createWorker("eng");
    })().catch((err) => {
      ocrWorkerPromise = null;
      throw err;
    });
  }
  return ocrWorkerPromise;
}

async function ocrDataUrl(dataUrl, timeoutMs = 15000) {
  const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([\s\S]+)$/.exec(dataUrl || "");
  if (!m) return "";
  let buf;
  try {
    buf = Buffer.from(m[1], "base64");
  } catch {
    return "";
  }
  const task = ocrQueue.then(async () => {
    const worker = await getOcrWorker();
    const { data } = await worker.recognize(buf);
    return String(data?.text || "")
      .replace(/\r/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 6000);
  });
  ocrQueue = task.catch(() => undefined);
  const timeout = new Promise((resolve) => setTimeout(() => resolve(""), timeoutMs));
  return Promise.race([task.catch(() => ""), timeout]);
}

async function ocrFoldMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) {
      out.push(m);
      continue;
    }
    const text = m.content.filter((p) => p.type === "text").map((p) => p.text).join(" ");
    const images = m.content.filter((p) => p.type === "image_url").map((p) => p.image_url?.url).filter(Boolean);
    const notes = [];
    for (let i = 0; i < images.length; i++) {
      const read = await ocrDataUrl(images[i]);
      notes.push(
        read
          ? `--- Text read from attached image ${i + 1} (OCR) ---\n${read}\n--- end of image ${i + 1} ---`
          : `(Attached image ${i + 1}: no readable text found.)`
      );
    }
    out.push({
      role: m.role,
      content: `${text}\n\n[The user attached ${images.length} screenshot(s); no vision model answered, so the text was read with OCR. Use it to answer. If it's not readable, tell them what you need and ask for the exact error text.]\n\n${notes.join("\n\n")}`
    });
  }
  return out;
}

/** One model call. Returns cleaned text or null. */
async function callOneAiModel(ep, messages, maxTokens, temperature, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(ep.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: ep.model,
        messages,
        max_tokens: maxTokens,
        temperature,
        stream: false
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      aiBench.set(aiKey(ep), Date.now() + AI_BENCH_MS);
      return null;
    }
    const raw = await res.text();
    let out = "";
    try {
      const json = JSON.parse(raw);
      out = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? json?.message?.content ?? "";
    } catch {
      out = raw;
    }
    if (typeof out !== "string") return null;
    const clean = out
      .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-z]*\n?/g, "").trim())
      .trim();
    if (clean.length < 2) return null;
    aiBench.delete(aiKey(ep));
    return clean;
  } catch {
    aiBench.set(aiKey(ep), Date.now() + AI_BENCH_MS);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Race a list of models in parallel; first usable answer wins. */
async function raceAiModels(endpoints, messages, maxTokens, temperature, timeoutMs = 14000) {
  return await new Promise((resolve) => {
    let pending = endpoints.length;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    if (endpoints.length === 0) return finish(null);
    for (const ep of endpoints) {
      callOneAiModel(ep, messages, maxTokens, temperature, timeoutMs)
        .then((clean) => {
          if (clean) finish({ text: clean, model: ep.model });
          else if (--pending === 0) finish(null);
        })
        .catch(() => {
          if (--pending === 0) finish(null);
        });
    }
  });
}

/** Does a reply look like a refusal / dead end we should retry? */
function looksWeakReply(text) {
  const t = String(text || "").toLowerCase();
  if (t.length < 25) return true;
  return /\b(i can't|i cannot|i'm unable|i am unable|as an ai|sorry, i can'?t help|i don'?t know how to help)\b/.test(t);
}

async function callAiGateway(messages, opts = {}) {
  const timeoutMs = Math.max(10000, Number(opts.timeoutMs) || 45000);
  try {
    return await withTimeout((async () => {
      const maxTokens = opts.maxTokens || aiCfg.maxTokens || 1200;
      const temperature = typeof opts.temperature === "number" ? opts.temperature : 0.55;
      let msgs = messages;
      const hasImages = msgs.some((m) => Array.isArray(m.content));
      if (hasImages) {
        const visionReply = await callVisionModels(msgs, maxTokens).catch((err) => {
          console.error("[vision] call failed:", err.message);
          return null;
        });
        if (visionReply) return visionReply;
        console.log("[vision] no vision model answered — falling back to OCR");
        msgs = await ocrFoldMessages(msgs).catch((err) => {
          console.error("[vision] OCR fallback failed:", err.message);
          return msgs;
        });
        const anyRead = msgs.some((m) => typeof m.content === "string" && m.content.includes("--- Text read from attached image"));
        if (!anyRead) {
          console.log("[vision] OCR found no readable text in the attachment(s)");
        }
      }
      messages = msgs;

      const tiers = [...new Set(AI_ENDPOINTS.map((e) => e.tier || 2))].sort((a, b) => a - b);
      for (const tier of tiers) {
        const all = AI_ENDPOINTS.filter((e) => (e.tier || 2) === tier);
        const healthy = all.filter(aiUsable);
        const list = healthy.length ? healthy : all;
        const winner = await raceAiModels(list, messages, maxTokens, temperature, tier === 3 ? 25000 : 14000).catch((err) => {
          console.error(`[ai] tier ${tier} race failed:`, err.message);
          return null;
        });
        if (winner && !looksWeakReply(winner.text)) {
          console.log(`[ai] answered by ${winner.model} (tier ${tier})`);
          return winner.text;
        }
        if (winner) {
          console.log(`[ai] weak reply from ${winner.model} — trying next tier`);
          const better = await raceAiModels(list.filter((e) => e.model !== winner.model), messages, maxTokens, Math.max(0.1, temperature - 0.15), 12000).catch(() => null);
          if (better) return better.text;
          return winner.text;
        }
      }
      return null;
    })(), timeoutMs, "AI gateway");
  } catch (err) {
    console.error("[ai] gateway timeout/error:", err.message);
    return null;
  }
}

/** Second-opinion pass: a senior-support rewrite when a draft looks thin. */
async function refineSupportReply(messages, draft, opts = {}) {
  if (aiCfg.smartRefine === false) return draft;
  const needs = draft.length < 220 || (opts.expectSteps && !/\b1[.)]\s/.test(draft));
  if (!needs) return draft;
  const system = messages.find((m) => m.role === "system")?.content || "";
  const convo = messages.filter((m) => m.role !== "system");
  const rewrite = [
    { role: "system", content: `${system}\n\nYou are reviewing a draft reply written by a junior support agent. Rewrite it so it is MORE helpful and smarter: lead with the direct answer, then numbered steps if there is a procedure, name the exact channel to visit (<#id>), for anything script/key related use the exact flow: go to the key channel → click **Get Loadstring** → click **Get key** → complete the steps → copy the key → **Redeem Key** on the LuaProtect panel (never send anyone to announcements for a script), and end with the single next thing the user should try. Fix anything vague or wrong. Keep it under 170 words, Discord plain text, no preamble. Output ONLY the improved reply.` },
    ...convo,
    { role: "assistant", content: draft },
    { role: "user", content: "Rewrite your previous draft into the best possible support reply using the rules above." }
  ];
  const better = await callAiGateway(rewrite, { maxTokens: 900, temperature: 0.35 }).catch(() => null);
  if (better && better.length > 40 && !looksWeakReply(better)) {
    console.log("[ai] draft refined by reviewer pass");
    return better;
  }
  return draft;
}

/** What kind of help is being asked for — drives the extra playbook hint. */
function detectSupportIntent(text) {
  const t = String(text || "").toLowerCase();
  if (/\b(key|loadstring|redeem|license|get key|linkvertise|lootlabs|checkpoint)\b/.test(t)) return "key";
  if (/\b(script|execute|executor|paste|code|copy|greenville|driving empire|game)\b/.test(t)) return "script";
  if (/\b(error|not work|doesn'?t work|broken|patched|kick|crash|fail|stuck|nothing happen|can'?t|issue|problem)\b/.test(t)) return "error";
  if (/\b(hi|hello|hey|yo|sup|wassup|what'?s up)\b/.test(t) && t.length < 40) return "greeting";
  return "general";
}

const KNOWN_EXECUTORS = [
  { name: "Delta", aliases: ["delta"], note: "Popular mobile/PC executor; make sure it's updated and you pasted the full loadstring." },
  { name: "Codex", aliases: ["codex"], note: "Mobile executor; update to latest build if scripts fail to execute." },
  { name: "Hydrogen", aliases: ["hydrogen"], note: "Mac/mobile executor; use the latest version and run the full loadstring." },
  { name: "Fluxus", aliases: ["fluxus"], note: "Executor; if it crashes, update it and rejoin the game before executing." },
  { name: "Arceus X", aliases: ["arceus x", "arceus", "arceusx"], note: "Mobile executor; make sure you're on the current version." },
  { name: "Vega X", aliases: ["vega x", "vegax", "vega"], note: "Mobile executor; update and paste the whole loadstring." },
  { name: "Solara", aliases: ["solara"], note: "Windows executor; update it and run after joining the game." },
  { name: "Wave", aliases: ["wave"], note: "Windows executor; use latest version and execute the full loadstring." },
  { name: "Celery", aliases: ["celery"], note: "Windows executor; update if execution fails." },
  { name: "Swift", aliases: ["swift"], note: "Executor; update and re-run the full loadstring." },
  { name: "Trigon", aliases: ["trigon"], note: "Executor; use latest build." },
  { name: "MacSploit", aliases: ["macsploit", "mac sploit"], note: "Mac executor; update before testing." },
  { name: "Cryptic", aliases: ["cryptic"], note: "Executor; update and execute the full loadstring." },
  { name: "Synapse Z", aliases: ["synapse z", "synapsez", "synapse"], note: "Executor; make sure it's updated." },
  { name: "Xeno", aliases: ["xeno"], note: "Executor; use latest version." },
  { name: "AWP", aliases: ["awp.gg", "awp"], note: "Executor; use latest version." },
  { name: "Velocity", aliases: ["velocity"], note: "Executor; use latest version." },
  { name: "Potassium", aliases: ["potassium"], note: "Executor; use latest version." },
  { name: "Seliware", aliases: ["seliware"], note: "Executor; use latest version." },
  { name: "Volcano", aliases: ["volcano"], note: "Executor; use latest version." },
];

function normalizeLookupText(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9\s.]/g, " ").replace(/\s+/g, " ").trim();
}

function detectExecutors(text) {
  const t = normalizeLookupText(text);
  if (!t) return [];
  const hits = [];
  for (const ex of KNOWN_EXECUTORS) {
    if (ex.aliases.some((a) => t.includes(a))) hits.push(ex);
  }
  return hits;
}

function detectGames(text) {
  const t = normalizeLookupText(text);
  const hits = [];
  if (/\b(greenville|gv)\b/.test(t)) hits.push("Greenville");
  if (/\b(driving empire|drivingempire|de)\b/.test(t)) hits.push("Driving Empire");
  return hits;
}

function detectIssueSignals(text) {
  const t = normalizeLookupText(text);
  return {
    keyIssue: /\b(key|redeem|linkvertise|get key|invalid key|expired key)\b/.test(t),
    scriptIssue: /\b(script|loadstring|execute|inject|attach)\b/.test(t),
    notWorking: /\b(not working|doesnt work|doesn t work|wont work|won t work|broken|failed|error|cant|cannot)\b/.test(t),
    fresh: /\b(fresh|new|just got|just generated|regenerated)\b/.test(t),
  };
}

function buildLookupContext(userText, ticket) {
  const text = String(userText || "");
  const mem = String(ticket?.memorySummary || "");
  const combined = `${text}\n${mem}\n${String(ticket?.lastUserText || "")}`;
  const executors = detectExecutors(combined);
  const games = detectGames(combined);
  const sig = detectIssueSignals(combined);
  const lines = [];
  if (games.length) lines.push(`Known game(s) mentioned: ${games.join(", ")}.`);
  if (executors.length) lines.push(`Known executor(s) mentioned: ${executors.map((e) => `${e.name} (${e.note})`).join("; ")}`);
  if (sig.keyIssue && sig.fresh && sig.notWorking) {
    lines.push("Likely issue: fresh key still not working. Check redeem step (must click Redeem Key on the panel), then click Get Loadstring AFTER redeeming, copy full loadstring, join game first, execute. If still failing, ask for exact error text/screenshot and confirm executor + game.");
  } else if (sig.keyIssue && sig.notWorking) {
    lines.push("Likely issue: key problem. Confirm they got key from #key channel, completed link steps, clicked Redeem Key, then clicked Get Loadstring after redeem.");
  } else if (sig.scriptIssue && sig.notWorking) {
    lines.push("Likely issue: script execution problem. Confirm redeemed key, full loadstring copied, correct game, executor updated, and check #status for patches.");
  }
  // If user named an unknown executor-like word, be honest but helpful
  const maybeExec = text.match(/\b(?:using|on|executor)\s+([a-z0-9._-]{2,30})\b/i);
  if (maybeExec && executors.length === 0) {
    const word = maybeExec[1];
    if (!/^(greenville|driving|empire|script|key|it|that|this|the|real|idk|nothing)$/i.test(word)) {
      lines.push(`User mentioned executor/name "${word}" but it's not in the known executor list. Don't guess; ask them to confirm the executor name spelling and share a screenshot of the error.`);
    }
  }
  return lines.join("\n");
}

const INTENT_PLAYBOOK = {
  key: "PLAYBOOK (key question): 1) go to the key channel, 2) click **Get Loadstring** on the LuaProtect panel, 3) click **Get key**, 4) complete the process on the link and copy the key, 5) click **Redeem Key** on the panel and enter the key. A key that isn't redeemed will not work; keys expire — generate a fresh one. Never send them to announcements for a script or key.",
  script: "PLAYBOOK (script question): scripts are ONLY given in the key channel — never announcements. Tell them: go to the key channel → click **Get Loadstring** → click **Get key** → complete the steps → copy the key → **Redeem Key** on the LuaProtect panel → then Get Loadstring gives the script. Copy the WHOLE loadstring, join the game first, paste into their executor and execute. Only Greenville and Driving Empire scripts exist.",
  error: "PLAYBOOK (troubleshooting): list the 4 most likely fixes in order — (a) did they get the key from the key channel and REDEEM it (Get Loadstring → Get key → complete → copy key → Redeem Key on the panel), (b) keys expire — generate a fresh key and redeem it, (c) click Get Loadstring again after redeeming and copy the whole script, (d) update the executor and rejoin the game; check the status channel for a patch notice. Ask for the exact error / screenshot if still stuck.",
  greeting: "PLAYBOOK (greeting): greet them warmly in one line, say you're the server's assistant, and ask what they need — a script, a key, or fixing something that stopped working.",
  general: "PLAYBOOK: answer directly, then guide them to the right channel and the exact next step. If it needs a human, say staff will take over."
};

/* ------------------------------------------------------------------ */
/* Server-wide assistant (public channels)                             */
/* ------------------------------------------------------------------ */

const chatCfg = {
  enabled: true,
  cooldownSeconds: 45,
  userCooldownSeconds: 90,
  minLength: 8,
  channels: [],
  ...(config.ai?.chat || {})
};

const chatCooldownAt = new Map(); // channelId -> ts
const userCooldownAt = new Map(); // userId -> ts
const chatTimers = new Map(); // channelId -> timeout

/* ------------------------------------------------------------------ */
/* Verify gate: unverified members typing in chat are told to verify  */
/* ------------------------------------------------------------------ */

const verifyCfg = {
  enabled: true,
  roleIds: [],
  roleNamePattern: "unverified",
  verifiedRoleIds: [],
  verifyChannelId: "",
  cooldownSeconds: 90,
  message:
    "{user} you need to **verify** to get full access to this channel — head to {verify} and verify. Chatting unlocks once you're verified.",
  ...(config.verification || {})
};

const verifyNagAt = new Map(); // userId -> ts

const DEFAULT_UNVERIFIED_PATTERN = "unverified|not[\\s_-]*verified|un[\\s_-]*verified";

function isUnverifiedMember(member) {
  if (!member || isStaff(member)) return false;
  const roles = member.roles?.cache;
  if (!roles || typeof roles.values !== "function") return false;
  const list = [...roles.values()];
  const roleIds = (Array.isArray(verifyCfg.roleIds) ? verifyCfg.roleIds : []).map(String).filter(Boolean);
  if (roleIds.length && list.some((r) => roleIds.includes(String(r.id)))) return true;
  let re = new RegExp(DEFAULT_UNVERIFIED_PATTERN, "i");
  try {
    if (verifyCfg.roleNamePattern) re = new RegExp(verifyCfg.roleNamePattern, "i");
  } catch {
    re = new RegExp(DEFAULT_UNVERIFIED_PATTERN, "i");
  }
  if (list.some((r) => re.test(r.name || ""))) return true;
  // Optional strict mode: if verified role IDs are configured, anyone without
  // one counts as unverified too.
  const verifiedIds = (Array.isArray(verifyCfg.verifiedRoleIds) ? verifyCfg.verifiedRoleIds : []).map(String).filter(Boolean);
  if (verifiedIds.length && !list.some((r) => verifiedIds.includes(String(r.id)))) return true;
  return false;
}

function findVerifyChannel(guild, excludeId) {
  if (!guild) return null;
  const id = String(verifyCfg.verifyChannelId || config.channels?.verify || "");
  if (id) {
    const byId = guild.channels.cache.get(id);
    if (byId) return byId;
  }
  return (
    guild.channels.cache.find(
      (c) =>
        c.isTextBased?.() &&
        String(c.id) !== String(excludeId || "") &&
        /verif/i.test(c.name || "")
    ) || null
  );
}

/**
 * If an unverified member types in the chat channel, tell them to verify.
 * Returns true when the message was handled here (no AI reply, no snooze).
 */
async function handleUnverifiedChatMessage(message) {
  if (!verifyCfg.enabled) return false;
  if (!message.guild || message.author.bot) return false;
  const channel = message.channel;
  if (typeof channel.isTextBased === "function" && !channel.isTextBased()) return false;
  if (isTicketChannel(channel)) return false;
  // The verify channel itself is where they're supposed to talk — never nag there.
  const verifyCh = findVerifyChannel(message.guild, channel.id);
  if (verifyCh && String(verifyCh.id) === String(channel.id)) return false;
  const member = message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!isUnverifiedMember(member)) return false;
  const now = Date.now();
  const cooldownMs = Math.max(5, Number(verifyCfg.cooldownSeconds) || 30) * 1000;
  const last = verifyNagAt.get(message.author.id) || 0;
  if (now - last >= cooldownMs) {
    verifyNagAt.set(message.author.id, now);
    if (verifyNagAt.size > 500) {
      for (const [k, ts] of verifyNagAt) if (now - ts > 60 * 60 * 1000) verifyNagAt.delete(k);
    }
    const verifyRef = verifyCh ? `<#${verifyCh.id}>` : "the verify step";
    const text = String(verifyCfg.message || "Please verify to get full access to this channel.")
      .replace(/\{user\}/g, `<@${message.author.id}>`)
      .replace(/\{verify\}/g, verifyRef)
      .replace(/\{channel\}/g, `<#${channel.id}>`);
    const me = message.guild.members.me;
    const perms = me ? channel.permissionsFor(me) : null;
    if (perms && !perms.has("SendMessages")) return true;
    const sent = await message
      .reply({ content: text, allowedMentions: { users: [message.author.id], roles: [], parse: [] } })
      .catch(() => channel.send({ content: text, allowedMentions: { users: [message.author.id], roles: [], parse: [] } }).catch(() => null));
    if (sent) await addCleanupReaction(sent);
    console.log(`[verify-gate] ${channel.name}: reminded ${message.author.tag} to verify`);
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Safety: duplicate prevention, response locks, fetch timeout         */
/* ------------------------------------------------------------------ */

const seenMessageIds = new Map(); // messageId -> ts
const SEEN_MESSAGE_TTL_MS = 10 * 60 * 1000;
function isDuplicateMessage(id) {
  if (!id) return false;
  const now = Date.now();
  const prev = seenMessageIds.get(id);
  if (prev && now - prev < SEEN_MESSAGE_TTL_MS) return true;
  seenMessageIds.set(id, now);
  if (seenMessageIds.size > 2000) {
    for (const [k, ts] of seenMessageIds) {
      if (now - ts > SEEN_MESSAGE_TTL_MS) seenMessageIds.delete(k);
      if (seenMessageIds.size < 1200) break;
    }
  }
  return false;
}

const channelReplyLocks = new Map(); // channelId -> { until, why }
/* ------------------------------------------------------------------ */
/* Double-text guards: one answer per message, never the same text twice.*/
/* ------------------------------------------------------------------ */

const answeredTriggers = new Map(); // `${channelId}:${messageId}` -> ts
const recentReplies = new Map(); // channelId -> { text, at }
const TRIGGER_TTL_MS = 10 * 60 * 1000;
const DUP_REPLY_WINDOW_MS = 90 * 1000;

function pruneAnsweredTriggers(now) {
  if (answeredTriggers.size < 400) return;
  for (const [k, ts] of answeredTriggers) if (now - ts > TRIGGER_TTL_MS) answeredTriggers.delete(k);
}

/** Already answered this exact user message? (double schedule / restart catch-up) */
function alreadyAnswered(channelId, messageId) {
  if (!channelId || !messageId) return false;
  const ts = answeredTriggers.get(`${channelId}:${messageId}`) || 0;
  return Date.now() - ts < TRIGGER_TTL_MS;
}

function markAnswered(channelId, messageId) {
  if (!channelId || !messageId) return;
  const now = Date.now();
  answeredTriggers.set(`${channelId}:${messageId}`, now);
  pruneAnsweredTriggers(now);
}

function normalizeForCompare(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Word overlap ratio (0..1) between two replies, stop-words ignored by length. */
function replySimilarity(a, b) {
  const A = new Set(normalizeForCompare(a).split(" ").filter((w) => w.length > 3));
  const B = new Set(normalizeForCompare(b).split(" ").filter((w) => w.length > 3));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / Math.min(A.size, B.size);
}

/** True when this channel just received essentially the same answer. */
function isDuplicateReply(channelId, text) {
  const last = recentReplies.get(channelId);
  if (!last) return false;
  if (Date.now() - last.at > DUP_REPLY_WINDOW_MS) return false;
  return replySimilarity(last.text, text) >= 0.7;
}

function rememberReply(channelId, text) {
  if (!channelId) return;
  recentReplies.set(channelId, { text, at: Date.now() });
  if (recentReplies.size > 300) {
    const now = Date.now();
    for (const [k, v] of recentReplies) if (now - v.at > DUP_REPLY_WINDOW_MS) recentReplies.delete(k);
  }
}

function acquireChannelReplyLock(channelId, why = "reply", ttlMs = 45000) {
  const now = Date.now();
  const cur = channelReplyLocks.get(channelId);
  if (cur && cur.until > now) return null;
  const lock = { until: now + ttlMs, why };
  channelReplyLocks.set(channelId, lock);
  return () => {
    const c = channelReplyLocks.get(channelId);
    if (c === lock) channelReplyLocks.delete(channelId);
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function withTimeout(promise, timeoutMs, label = "operation") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isQuestionForAssistant(text) {
  const t = String(text || "").trim();
  if (t.length < chatCfg.minLength) return false;
  if (/^(https?:\/\/\S+)$/.test(t)) return false;
  if (/^[!./]/.test(t)) return false; // other bot commands
  const lower = t.toLowerCase();
  const asks = t.includes("?") || /\b(how|where|what|why|when|which|can i|could i|do i|does|anyone know|need help|help me|is there|any way)\b/.test(lower);
  if (asks) return true;
  return Boolean(matchFaq(t));
}

function buildChatSystemPrompt(guild) {
  const guides = (config.guides || []).map((g) => `Q: ${g.question}\nA: ${g.answer}`).join("\n\n");
  const faq = (config.faq || []).map((f) => `Q: ${f.question}\nA: ${f.answer}`).join("\n\n");
  const scriptsCh = channelMention(config.channels?.scripts) || "the scripts channel";
  const keyCh = channelMention(config.channels?.key) || "the key channel";
  const statusCh = channelMention(config.channels?.status) || "the status channel";
  const gamesList = (config.supportedGames || []).join(" and ") || "Greenville and Driving Empire";
  return `You are "${aiCfg.persona}", the helpful server assistant for the Discord server "${guild ? guild.name : "this server"}" — a gaming/scripts community. You are replying in a PUBLIC chat channel, so keep it short and friendly (max ~80 words, 1–3 short paragraphs, no headings, no tables).

Server channels (link them with <#id> when relevant):
${buildChannelGuide()}

Rules:
- SUPPORTED GAMES: we ONLY have scripts for ${gamesList}. If asked about any other game, say we only have scripts for ${gamesList} right now and point them to ${keyCh}. Never claim a script exists for another game.
- SCRIPT + KEY CHANNEL: ${keyCh} is the ONLY place to get scripts and keys. NEVER tell anyone to go to announcements (or a "scripts channel") for a script — scripts are never posted in announcements.
- The script/key flow is ALWAYS: go to ${keyCh} → click **Get Loadstring** → click **Get key** → complete the steps → copy the key → click **Redeem Key** on the LuaProtect panel → then Get Loadstring gives the script. A key that isn't redeemed does not work.
- Answer the question directly in the first sentence, then point them to the right channel: scripts/keys → ${keyCh}, status/patched notices → ${statusCh}.
- If it needs a staff member, an account action, a refund or a specific unreleased script, say to open a ticket with the 🎫 Open Ticket button.
- You CAN see image attachments — if someone sends a screenshot, read it and answer based on what it shows.
- If someone just @mentions you or says hi/hello, greet them back briefly and ask what they need help with (scripts for the supported games, keys, or opening a ticket). Never ask them to repeat their question — you can see their message.
- Never ping @everyone/@here, never claim to be human, never invent links or keys.
- No preamble or labels — output ONLY the message to send.

Script & key guides:
${guides || "(none)"}

FAQ:
${faq || "(none)"}`;
}

function buildStaffSystemPrompt(guild, author) {
  const keyCh = channelMention(config.channels?.key) || "the key channel";
  const howCh = channelMention(config.channels?.howToGetKey) || "the how-to-get-key channel";
  const annCh = channelMention(config.channels?.announcements) || "the announcements channel";
  const statusCh = channelMention(config.channels?.status) || "the status channel";
  const who = author ? `@${author.username} (id ${author.id})` : "the server owner";
  return `You are "${aiCfg.persona}" — the private bot assistant for the OWNER / STAFF of the Discord server "${guild ? guild.name : "this server"}". You are now talking directly to ${who}, who is the server owner or a staff member — NOT a ticket user.

Rules:
- Reply to their message directly, like a competent bot assistant talking to its owner. Short: 1-3 sentences, no fluff.
- NEVER greet them like a new ticket. Never say "thanks for opening a ticket", "what can I help you with today", or list "Getting a script / key issues / something else". They are in charge.
- If they ask a question about the server, scripts or keys, use the exact facts:
  - Scripts + keys are ONLY in ${keyCh}: click **Get Loadstring** → click **Get key** → complete the steps → copy the key → **Redeem Key** on the LuaProtect panel → then Get Loadstring gives the script.
  - Step-by-step guide: ${howCh}.
  - Announcements: ${annCh} (server news only — scripts are never posted there).
  - Status / patch notices: ${statusCh}.
- If they ask you to post / announce a message, you can do it if they say: \`@Nexus Ai make a message in #announcements saying <text>\` (or "announce in #announcements: <text>").
- Output ONLY the message text to send — no labels, no quotes, no preamble.`;
}

async function runGeneralAssistantReply(message, opts = {}) {
  const channel = message.channel;
  const release = acquireChannelReplyLock(channel.id, "general-reply", 45000);
  if (!release) {
    console.log(`[ai-chat] ${channel.name}: reply already in flight — skipping`);
    return;
  }
  try {
  const guild = message.guild;
  const staffMode = Boolean(opts.staff);
  chatTimers.delete(channel.id);
  const fetched = await channel.messages.fetch({ limit: 12 }).catch(() => null);
  const history = fetched
    ? [...fetched.values()]
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .filter((m) => (m.content || "").trim() || collectImageUrls(m).length > 0)
    : [];
  const messages = [{ role: "system", content: staffMode ? buildStaffSystemPrompt(guild, message.author) : buildChatSystemPrompt(guild) }];
  const imageCutoff = Date.now() - 10 * 60 * 1000;
  for (const m of history.slice(staffMode ? -5 : -10)) {
    const content = (m.content || "").trim().slice(0, 800);
    const images = m.author.id === client.user.id || m.createdTimestamp < imageCutoff ? [] : await toImageDataUrls(m);
    if (!content && images.length === 0) continue;
    if (m.author.id === client.user.id) {
      if (m.embeds.length > 0 || m.components.length > 0) continue;
      messages.push({ role: "assistant", content });
    } else if (!m.author.bot) {
      const images = collectImageUrls(m);
      const label = `${m.author.username}: ${content}${images.length && !content ? "(sent an image)" : ""}`;
      messages.push({ role: "user", content: withImageParts(label, images) });
    }
  }

  await channel.sendTyping().catch(() => {});
  const genOpts = staffMode ? { maxTokens: 400, temperature: 0.4 } : { maxTokens: 350, temperature: 0.6 };
  let reply = await callAiGateway(messages, genOpts).catch(() => null);
  if (!reply && messages.some((m) => Array.isArray(m.content))) {
    reply = await callAiGateway(stripImageParts(messages), genOpts).catch(() => null);
  }
  if (!reply) {
    const hit = matchFaq(message.content);
    if (hit) reply = hit.answer;
  }
  if (!reply) return;
  const text = sanitizeMentions(reply.length > 700 ? reply.slice(0, 700) + "…" : reply);
  chatCooldownAt.set(channel.id, Date.now());
  if (alreadyAnswered(channel.id, message.id)) {
    console.log(`[ai-chat] ${channel.name}: already answered that message — skipping duplicate`);
    return;
  }
  if (isDuplicateReply(channel.id, text)) {
    console.log(`[ai-chat] ${channel.name}: near-identical reply just went out — skipping duplicate`);
    return;
  }
  markAnswered(channel.id, message.id);
  rememberReply(channel.id, text);
  const sent = await channel.send({ content: text, allowedMentions: { parse: [] } }).catch(() => null);
  await addCleanupReaction(sent);
  markBotConversation(channel.id, message.author.id);
  console.log(`[ai-chat] ${channel.name}: answered ${message.author.tag}${staffMode ? " (owner/staff)" : ""}`);
  } catch (err) {
    console.error(`[ai-chat] ${channel.name}: reply failed:`, err?.message || err);
  } finally {
    release();
  }
}

/* Names the bot answers to when someone calls it without a ping. */
function botNameAliases() {
  const raw = [
    client.user?.globalName,
    client.user?.username,
    String(client.user?.username || "").split("#")[0],
    "Nexus Ai",
    "Nexus"
  ];
  const aliases = new Set();
  for (const n of raw) {
    const clean = String(n || "").trim().replace(/\s+/g, " ").toLowerCase();
    if (!clean) continue;
    aliases.add(clean);
    const first = clean.split(" ")[0];
    if (first.length >= 3) aliases.add(first);
  }
  return [...aliases].sort((a, b) => b.length - a.length);
}

/**
 * True when a message CALLS the bot by name ("nexus, how do i get the key?",
 * "hey nexus ai"), and false when it merely talks ABOUT it in third person
 * ("nexus is down", "nexus posted the key").
 */
function isCallingBotByName(message) {
  const text = String(message.content || "")
    .replace(/<@!?\d+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return false;
  const names = botNameAliases().map((n) => escapeRegex(n)).join("|");
  const lead = new RegExp(
    `^(?:(?:hey|hi|hiya|yo|oi|sup|ok|okay|hello|listen|so|ahem)[\\s,!.:-]+)?(?:${names})(?=$|[\\s?!,.:;-])`,
    "i"
  );
  const m = text.match(lead);
  if (m) {
    const rest = text.slice(m[0].length).replace(/^[\s?!,.:;-]+/, "").trim();
    if (!rest) return true; // the message is just the name
    // Third-person talk about the bot, not a call to it.
    const aboutBot = /^(?:is|are|was|were|has|had|does|did|said|says|replied|replies|posts?|posted|sent|made|doesn'?t|isn'?t|won'?t|can'?t|should|needs?|keeps?|bot\b|assistant\b|ai\b)/i;
    if (aboutBot.test(rest) && !/\?\s*$/.test(text)) return false;
    return true;
  }
  // Called at the end of a question: "how do i get the key nexus?"
  if (/\?\s*$/.test(text)) {
    const trail = new RegExp(`(?:^|[\\s,])@?(?:${names})\\s*[?!]*$`, "i");
    if (trail.test(text)) return true;
  }
  return false;
}

/* Direct address only: a real ping, "@name", or calling the bot by name. */
function isDirectBotMention(message) {
  if (message.mentions?.users?.has(client.user?.id)) return true;
  const content = String(message.content || "").toLowerCase();
  const name = String(client.user?.username || "").split("#")[0].toLowerCase();
  if (name && content.includes(`@${name}`)) return true;
  return isCallingBotByName(message);
}

/*
 * "Still talking to it": after the bot replies to someone, their next messages
 * in the same channel keep going to the bot without re-typing its name.
 */
const CONVO_WINDOW_MS = Math.max(60, Number(config.ai?.conversationWindowSeconds) || 180) * 1000;
const botConvoUntil = new Map(); // `${channelId}:${userId}` -> expiry ts

function convoKey(channelId, userId) {
  return `${channelId || ""}:${userId || ""}`;
}

function markBotConversation(channelId, userId) {
  if (!channelId || !userId) return;
  botConvoUntil.set(convoKey(channelId, userId), Date.now() + CONVO_WINDOW_MS);
  if (botConvoUntil.size > 500) {
    const now = Date.now();
    for (const [k, until] of botConvoUntil) if (until <= now) botConvoUntil.delete(k);
  }
}

function clearBotConversation(channelId, userId) {
  botConvoUntil.delete(convoKey(channelId, userId));
}

function isContinuingBotConversation(message) {
  const channelId = message.channelId || message.channel?.id;
  const until = botConvoUntil.get(convoKey(channelId, message.author?.id)) || 0;
  if (until <= Date.now()) return false;
  const text = String(message.content || "").trim();
  if (!text) return false;
  if (/^[!./]/.test(text)) return false; // some other bot's command
  // Talking to a specific other person, not the bot.
  const others = [...(message.mentions?.users?.values?.() || [])].filter((u) => u.id !== client.user?.id);
  if (others.length > 0) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Ping hygiene: the bot only notifies the person it is answering.      */
/* ------------------------------------------------------------------ */

/** Strip @everyone/@here, user and role mentions out of AI-written text so a
 *  reply can never ping somebody who wasn't part of the conversation. */
function sanitizeMentions(text) {
  return String(text || "")
    .replace(/@everyone/gi, "everyone")
    .replace(/@here/gi, "here")
    .replace(/<@!?(\d{15,25})>/g, (_m, id) => (id === client.user?.id ? "Nexus" : ""))
    .replace(/<@&(\d{15,25})>/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/* "shut up" / "stop talking" in a channel = go quiet there for a while. */
const SNOOZE_MS = 10 * 60 * 1000;
const channelSnoozeUntil = new Map();

function wantsBotQuiet(text) {
  const t = String(text || "").toLowerCase().replace(/[^a-z0-9'!? ]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > 60) return false;
  return /^(?:please |pls |ok |okay |alright )?(?:shut ?up|shut it|stfu|stop(?: talking| it| replying| answering)?|be quiet|quiet|silence|enough|shush|go away|nobody asked|no one asked|leave me alone|hush)\b/.test(t) && !/\?/.test(t);
}

function snoozeChannel(channelId) {
  if (!channelId) return;
  channelSnoozeUntil.set(channelId, Date.now() + SNOOZE_MS);
}

function isChannelSnoozed(channelId) {
  const until = channelSnoozeUntil.get(channelId) || 0;
  if (until <= Date.now()) {
    channelSnoozeUntil.delete(channelId);
    return false;
  }
  return true;
}

function isBotMentioned(message) {
  if (isDirectBotMention(message)) return true;
  return isContinuingBotConversation(message);
}

/* ------------------------------------------------------------------ */
/* Staff @mention: post a message in another channel ("announce")      */
/* ------------------------------------------------------------------ */

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Work out which channel the staff member is talking about. */
async function resolveTargetChannel(guild, rawText, text) {
  if (!guild) return null;
  const raw = String(rawText || "");
  // 1. A picked channel mention: <#123...> — fetch it if the cache missed it.
  const tag = raw.match(/<#(\d{10,25})>/);
  if (tag) {
    const ch =
      guild.channels.cache.get(tag[1]) ||
      (await guild.channels.fetch(tag[1]).catch(() => null));
    return ch ? { channel: ch, label: `<#${ch.id}>` } : null;
  }
  // 2. A typed #channel-name or "in/to <name>".
  const cand = [...guild.channels.cache.values()]
    .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => b.name.length - a.name.length);
  const lower = String(text || "").toLowerCase();
  for (const ch of cand) {
    const n = escapeRegex(ch.name.toLowerCase());
    const re = new RegExp(`(?:^|\\s)#${n}(?:$|\\s|[.,!?:;])|\\b(?:in|to|into|on)\\s+(?:the\\s+)?${n}(?:$|\\s|[.,!?:;])`, "i");
    if (re.test(lower)) return { channel: ch, label: `<#${ch.id}>` };
  }
  // 3. A configured channel name (config.channels.*) said on its own.
  for (const [key, id] of Object.entries(config.channels || {})) {
    if (!id) continue;
    const n = escapeRegex(String(key).toLowerCase());
    if (new RegExp(`\\b(?:in|to|into|on)\\s+(?:the\\s+)?${n}\\b`, "i").test(lower)) {
      const ch =
        guild.channels.cache.get(String(id)) ||
        (await guild.channels.fetch(String(id)).catch(() => null));
      if (ch) return { channel: ch, label: `<#${ch.id}>` };
    }
  }
  return null;
}

/** Pull the message text out of "make a message in #ch saying X". */
function extractAnnounceBody(rawText) {
  const body = String(rawText || "").replace(/<@!?\d+>/g, " ").replace(/\s+/g, " ").trim();
  if (!body) return "";
  const clean = (s) =>
    String(s || "")
      .trim()
      .replace(/^["“”']|["“”']$/g, "")
      .replace(/^(?:that|saying|which says|to say)\\s+/i, "")
      .trim();

  const quoted = body.match(/["“”]([^"“”]{2,1800})["“”]/);
  if (quoted) return clean(quoted[1]);

  const say = body.match(/\b(?:saying|that says|that say|reading|with the message|message is|message:)\b\s*:?\s*([\s\S]+)$/i);
  if (say) {
    const out = clean(say[1]);
    if (out.length > 1) return out;
  }

  const verbs =
    "(?:can you\\s+|could you\\s+|would you\\s+|please\\s+|pls\\s+)?(?:make|create|post|send|write|put|add|announce|say|tell(?:\\s+(?:everyone|them|people))?|message)";
  const noun = "(?:a\\s+|an\\s+|the\\s+)?(?:new\\s+)?(?:message|announcement|post|update|notice|text)?";
  const chan = "(?:<#\\d{10,25}>|#[a-z0-9-]+|[a-z0-9-]+)";

  // "say hello in #general" / "announce the key system is fixed in #announcements"
  const trailing = body.match(
    new RegExp(`^${verbs}[\\s,]*${noun}[\\s,]*([\\s\\S]+?)[\\s,]+(?:in|to|into|on)\\s+(?:the\\s+)?${chan}\\s*[.!]?\\s*$`, "i")
  );
  if (trailing) {
    const out = clean(trailing[1]);
    if (out.length > 1) return out;
  }

  // "post in #announcements: servers are back up" / "announce in #announcements that ..."
  const leading = body.match(
    new RegExp(`^${verbs}[\\s,]*${noun}[\\s,]*(?:in|to|into|on)\\s+(?:the\\s+)?${chan}[\\s,:]*(?:saying|that|:)?[\\s:]*([\\s\\S]+)$`, "i")
  );
  if (leading) {
    const out = clean(leading[1]);
    if (out.length > 1) return out;
  }

  return "";
}

/** Fallback: "announce in announcements that ..." without a channel mention. */
function defaultAnnounceTarget(guild, text) {
  if (!guild) return null;
  const lower = String(text || "").toLowerCase();
  if (!/\b(announcement|announcements|announce)\b/.test(lower)) return null;
  const id = config.channels?.announcements;
  if (!id) return null;
  const ch = guild.channels.cache.get(String(id));
  return ch ? { channel: ch, label: `<#${ch.id}>` } : null;
}

const BLOCKED_ANNOUNCE_RE = /^(purge|clear|clean|close|lock|unlock|kick|ban|unban|mute|unmute|timeout|warn|rename|slowmode|topic|panel|card)\b/i;

/** True when this staff mention is asking the bot to post something somewhere. */
async function parseAnnounceCommand(message, guild) {
  if (!isBotMentioned(message)) return null;
  const raw = String(message.content || "");
  const text = raw.replace(/<@!?\d+>/g, " ").replace(/\s+/g, " ").trim();
  if (BLOCKED_ANNOUNCE_RE.test(text)) return null;
  if (!/\b(make|create|post|send|write|put|add|announce|announcement|message|say|tell|update)\b/i.test(text)) return null;
  const target =
    (await resolveTargetChannel(guild, raw, text)) || defaultAnnounceTarget(guild, text);
  if (!target) return null;
  const body = extractAnnounceBody(raw);
  if (!body || body.length < 2) return null;
  return { channel: target.channel, body };
}

async function handleAnnounceCommand(message) {
  if (!message.guild || message.author.bot) return false;
  const member = message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!isStaff(member)) return false;
  const parsed = await parseAnnounceCommand(message, message.guild);
  if (!parsed) return false;

  const { channel: target, body } = parsed;
  const cleanText = body.replace(/<@!?\d+>/g, "").replace(/\s+/g, " ").trim().slice(0, 1900);
  if (!cleanText) return false;

  const me = message.guild.members.me;
  const perms = me ? target.permissionsFor(me) : null;
  if (perms && !perms.has(PermissionFlagsBits.SendMessages)) {
    await message.channel
      .send({ content: `I can't post in <#${target.id}> — I'm missing **Send Messages** there.`, allowedMentions: { parse: [] } })
      .catch(() => {});
    return true;
  }

  const sent = await target
    .send({ content: cleanText, allowedMentions: { parse: [] } })
    .catch((err) => err);
  if (sent instanceof Error || !sent) {
    const reason = sent && sent.message ? sent.message : "unknown error";
    await message.channel
      .send({ content: `Could not post in <#${target.id}>: ${reason}`, allowedMentions: { parse: [] } })
      .catch(() => {});
    return true;
  }

  await sendLog(message.guild, "📣 Message Posted", 0x7c3aed, [
    { name: "Channel", value: `<#${target.id}>`, inline: true },
    { name: "By", value: `${message.author.tag}`, inline: true },
    { name: "Message", value: cleanText.slice(0, 900), inline: false }
  ]);
  if (message.channel.id !== target.id) {
    const confirm = await message.channel
      .send({ content: `📣 Posted in <#${target.id}>: ${cleanText.slice(0, 300)}`, allowedMentions: { parse: [] } })
      .catch(() => null);
    await addCleanupReaction(confirm);
  }
  console.log(`[announce] ${message.author.tag} → posted in #${target.name} (${target.id}): ${cleanText.slice(0, 80)}`);
  return true;
}

/* ------------------------------------------------------------------ */
/* Staff @mention commands: "unmute him" + @Nexus Ai                   */
/* ------------------------------------------------------------------ */

const STAFF_CMD_RE = /^(create|open|new|unmute|mute|timeout|kick|ban|unban|purge|clear|clean|close|lock|unlock|add|remove|rename|slowmode|topic|warn|panel|card|summarize|summarise|summerize|summery|summary|tldr)\b/i;

/** "summerize what he wants" / "tldr" / "summarize this ticket" */
function isSummarizeRequest(text) {
  const t = String(text || "").toLowerCase().replace(/^[\s@!.,]+/, "").trim();
  if (!t) return false;
  if (/^(sum+[aeu]?r?i[sz]e|summary|summery|sum up|tldr|tl;dr)\b/i.test(t)) return true;
  return /\b(summarize|summarise|summerize|summery|tldr|sum up)\b/i.test(t);
}

/** "add ticket card back" / "post the ticket panel" / "bring back the card" */
function wantsTicketPanel(text) {
  const t = String(text || "").toLowerCase();
  if (!/\b(panel|card)\b/.test(t)) return false;
  return /\b(add|post|send|rep?ost|resend|restore|put|bring|back|again|missing|gone|deleted|repost)\b/.test(t) || /^(panel|card)\b/.test(t.trim());
}

const STAFF_CMD_STOPWORDS = new Set([
  "him", "her", "them", "this", "that", "the", "user", "member", "person", "guy", "girl", "boy",
  "someone", "everyone", "please", "pls", "plz", "for", "from", "and", "now", "again", "right",
  "away", "thanks", "thank", "you", "nexus", "bot", "ai", "in", "on", "to", "of", "a", "an",
  "it", "his", "their", "there", "here", "back", "unmute", "mute", "timeout", "kick", "ban",
  "unban", "purge", "clear", "clean", "close", "lock", "ticket", "minutes", "minute", "min", "mins",
  "hours", "hour", "hr", "hrs", "days", "day", "seconds", "secs", "messages", "message", "chat",
  "channel", "the", "all", "these", "add", "remove", "rename", "slowmode", "topic", "warn", "lock",
  "unlock", "to", "into", "with", "this", "ticket", "from", "slowmode", "seconds", "sec", "s",
  "summarize", "summarise", "summerize", "summary", "summery", "tldr", "what", "does", "wants", "want"
]);

function stripBotMentionText(text) {
  const name = String(client.user?.username || "").toLowerCase();
  let out = String(text || "");
  // Raw mention tags (<@id>, <@!id>) must not block the verb match:
  // staff often types "@Nexus Ai add @user to this ticket" — the ping comes first.
  out = out.replace(/<@!?\d+>/g, " ");
  if (name) out = out.replace(new RegExp(`@?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"), " ");
  // Leading typed name call ("nexus add @user to this ticket") — only the call,
  // not the word inside an announcement body.
  out = out.replace(/^\s*/, "");
  for (const alias of botNameAliases()) {
    const re = new RegExp(`^@?${escapeRegex(alias)}(?=$|[\\s,!.:;-])[\\s,!.:;-]*`, "i");
    if (re.test(out)) {
      out = out.replace(re, " ");
      break;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function parseDurationMinutes(text, fallback) {
  const m = String(text || "").match(/\b(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\b/i);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (/^s/.test(unit)) return Math.max(1, Math.round(n / 60));
    if (/^m/.test(unit)) return n;
    if (/^h/.test(unit)) return n * 60;
    if (/^d/.test(unit)) return n * 60 * 24;
  }
  const bare = String(text || "").match(/\b(\d{1,4})\b/);
  if (bare && !/^\d{15,20}$/.test(bare[1])) return Number(bare[1]);
  return fallback;
}

/** Resolve who a staff command is aimed at (mention, id, name, or recent context). */
async function resolveStaffTarget(message, argsText, recent) {
  const botId = client.user.id;
  const guild = message.guild;
  const fetchMember = async (userLike) => {
    if (!userLike || userLike.id === botId) return null;
    return (
      guild.members.cache.get(userLike.id) ||
      (await guild.members.fetch(userLike.id).catch(() => null))
    );
  };

  // 1. A real @mention on the command message (or the message before it).
  for (const u of message.mentions?.users?.values?.() || []) {
    if (u.id === botId) continue;
    const m = await fetchMember(u);
    if (m) return m;
  }

  // 2. A numeric user id in the text.
  const idMatch = argsText.match(/\b(\d{15,20})\b/);
  if (idMatch) {
    const m = await fetchMember({ id: idMatch[1] });
    if (m) return m;
  }

  // 3. A username / display name mentioned in the text.
  const tokens = String(argsText || "")
    .toLowerCase()
    .replace(/[^a-z0-9_.\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STAFF_CMD_STOPWORDS.has(w));
  if (tokens.length) {
    const members = await guild.members.fetch().catch(() => guild.members.cache);
    for (const m of members.values()) {
      if (m.user.bot || m.id === botId) continue;
      const names = [m.user.username, m.user.globalName, m.displayName, m.nickname]
        .filter(Boolean)
        .map((n) => String(n).toLowerCase());
      if (tokens.some((t) => names.some((n) => n === t || n.replace(/\s+/g, "") === t || n.replace(/_/g, "") === t.replace(/_/g, "")))) {
        return m;
      }
    }
  }

  // 3b. Someone the auto-mod muted in the last 30 minutes — "unmute him" right after a filter action.
  if (recentMutes.size > 0) {
    const latest = [...recentMutes.entries()]
      .filter(([, at]) => Date.now() - at < 30 * 60 * 1000)
      .sort((a, b) => b[1] - a[1])[0];
    if (latest) {
      const muted = await fetchMember({ id: latest[0] });
      if (muted) return muted;
    }
  }

  // 4. Scan recent messages for the target — filter-log embeds first, then mentions.
  for (const m of recent) {
    if (m.author?.bot) {
      for (const e of m.embeds || []) {
        for (const f of e.fields || []) {
          if (/^(user|member|target|offender)$/i.test(f.name)) {
            const idm = String(f.value).match(/\((\d{15,20})\)/);
            if (idm) {
              const target = await fetchMember({ id: idm[1] });
              if (target) return target;
            }
          }
        }
      }
    }
  }
  for (const m of recent) {
    for (const u of m.mentions?.users?.values?.() || []) {
      if (u.id === botId || u.id === message.author.id) continue;
      const target = await fetchMember(u);
      if (target) return target;
    }
  }

  // 5. Whoever last spoke in the channel (not staff, not the bot) — "unmute him".
  for (const m of recent) {
    if (m.author?.bot) continue;
    if (m.author.id === message.author.id) continue;
    const mem = await guild.members.fetch(m.author.id).catch(() => m.member || null);
    if (mem && !isStaff(mem)) return mem;
  }
  return null;
}

async function postTicketSummary(channel, authorId) {
  const summary = await summarizeChannel(channel, channel.guild);
  const embed = new EmbedBuilder()
    .setColor(0x7c3aed)
    .setTitle(`📝 Ticket Summary · #${channel.name}`)
    .setDescription((summary || "No summary available.").slice(0, 4000))
    .setFooter({ text: "Nexus Support · AI summary" })
    .setTimestamp();
  const sent = await channel.send({ embeds: [embed] }).catch(() => null);
  if (!sent) return null;
  await addCleanupReaction(sent);
  if (authorId) markBotConversation(channel.id, authorId);
  return sent;
}

// Command messages already executed — stops a ping from re-running an older
// command just because the current message lacks a verb (e.g. "summarize").
const handledStaffCmdIds = new Set();
function markStaffCmdHandled(messageId) {
  if (!messageId) return;
  handledStaffCmdIds.add(String(messageId));
  if (handledStaffCmdIds.size > 500) {
    const first = handledStaffCmdIds.values().next().value;
    handledStaffCmdIds.delete(first);
  }
}

async function handleStaffMentionCommand(message) {
  if (!message.guild || message.author.bot) return false;
  const member = message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!member) {
    console.log(`[staff-cmd] ${message.channel.name}: mention by ${message.author.tag} — member not found`);
    return false;
  }
  if (!isStaff(member)) {
    console.log(`[staff-cmd] ${message.channel.name}: mention by ${message.author.tag} — not staff (roles: ${[...(member.roles?.cache?.values?.() || [])].map((r) => r.name).join(", ") || "none"})`);
    return false;
  }
  const channel = message.channel;
  const guild = message.guild;
  const me = guild.members.me;
  const perms = me ? channel.permissionsFor(me) : null;
  if (perms && !perms.has("SendMessages")) return false;

  const currentText = stripBotMentionText(message.content);
  const fetched = await channel.messages.fetch({ limit: 15 }).catch(() => null);
  const recent = fetched
    ? [...fetched.values()]
        .filter((m) => m.id !== message.id)
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
    : [];

  // "make a message in #announcements saying ..." — post it for the staff member
  // (works from public channels AND from inside a ticket).
  if (!STAFF_CMD_RE.test(currentText)) {
    const posted = await handleAnnounceCommand(message).catch((err) => {
      console.error("Announce command failed:", err);
      return false;
    });
    if (posted) return true;
  }

  let cmdText = currentText;
  let cmdMessage = message;
  if (!STAFF_CMD_RE.test(cmdText)) {
    // Staff often types the command as one message, then pings the bot in the next one.
    const prev = recent.find(
      (m) =>
        m.author.id === message.author.id &&
        !handledStaffCmdIds.has(String(m.id)) &&
        Date.now() - m.createdTimestamp < 5 * 60 * 1000 &&
        STAFF_CMD_RE.test(stripBotMentionText(m.content))
    );
    if (!prev) {
      // Special-case: "make a ticket..." / "make ticket for ..." (not in STAFF_CMD_RE because "make a message" is announce)
      if (/\bmake\b/i.test(cmdText) && /\bticket\b/i.test(cmdText)) {
        // Normalize to a verb STAFF_CMD_RE knows so it actually creates the ticket
        // instead of falling through to the AI (which just claims it did).
        cmdText = stripBotMentionText(currentText).replace(/^\s*make\b/i, "create");
        cmdMessage = message;
      } else {
        console.log(`[staff-cmd] ${channel.name}: ${message.author.tag} mention "${currentText.slice(0, 80)}" — no command found, handing to AI`);
        return false;
      }
    } else {
    cmdText = stripBotMentionText(prev.content);
    cmdMessage = prev;
    }
  }

  const verbMatch = cmdText.match(STAFF_CMD_RE);
  if (!verbMatch) return false;
  const verb = verbMatch[1].toLowerCase();
  const rest = cmdText.slice(verbMatch[0].length).trim();
  markStaffCmdHandled(cmdMessage.id);

  const reply = async (content, ok = true) => {
    const sent = await channel.send({ content: content.slice(0, 1900), allowedMentions: { parse: [] } }).catch(() => null);
    await addCleanupReaction(sent);
    autoDeleteReply(sent);
    markBotConversation(channel.id, message.author.id);
    console.log(`[staff-cmd] ${channel.name}: ${message.author.tag} → ${verb} (${ok ? "ok" : "failed"})`);
    return true;
  };

  // Create/open a ticket (optionally for a named user, optionally add users).
  if ((verb === "create" || verb === "open" || verb === "new" || verb === "make") && /\bticket\b/i.test(cmdText)) {
    const mentioned = [...(cmdMessage.mentions?.users?.values?.() || [])].filter((u) => u.id !== client.user?.id);
    // "create a ticket for him/her/them" — pronouns resolve from channel context,
    // never from fuzzy name matching ("him" would match random usernames).
    const pronounTarget = /\b(him|her|them|they|that (?:guy|person|user|member)|this (?:guy|person|user|member)|the (?:user|person|guy|member))\b/i.test(rest || "");
    let nameSource = String(rest || "")
      .replace(/\b(a|the|ticket|for|and|add|to|this|please|pls|can|you|me|make|create|open|new)\b/gi, " ")
      .replace(/<@!?\d+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (pronounTarget) nameSource = "";

    const resolveByName = async (name) => {
      if (!name || name.length < 2) return null;
      const q = name.toLowerCase();
      const members = await guild.members.fetch().catch(() => guild.members.cache);
      for (const m of members.values()) {
        if (m.user.bot) continue;
        const names = [m.user.username, m.user.globalName, m.displayName, m.nickname]
          .filter(Boolean)
          .map((n) => String(n).toLowerCase());
        if (names.some((n) => n === q || n.replace(/\s+/g, "") === q || n.includes(q) || q.includes(n))) return m;
      }
      return null;
    };

    const targets = [];
    for (const u of mentioned) {
      const m = guild.members.cache.get(u.id) || await guild.members.fetch(u.id).catch(() => null);
      if (m && !targets.find((x) => x.id === m.id)) targets.push(m);
    }
    // Pronoun target: whoever last spoke in the channel (not staff, not the bot).
    if (targets.length === 0 && pronounTarget) {
      for (const m of recent) {
        if (m.author?.bot || m.author?.id === message.author.id) continue;
        const mem = guild.members.cache.get(m.author.id) || await guild.members.fetch(m.author.id).catch(() => null);
        if (mem && !isStaff(mem)) {
          targets.push(mem);
          break;
        }
      }
      if (targets.length === 0) {
        return reply("Couldn't tell who you mean — mention them or use their name.", false);
      }
    }
    // try resolving remaining name tokens
    if (targets.length === 0 && nameSource) {
      // split by "and"/comma for multiple names
      const parts = nameSource.split(/\s*(?:,|\band\b)\s*/i).map((x) => x.trim()).filter(Boolean);
      for (const part of parts) {
        const m = await resolveByName(part);
        if (m && !targets.find((x) => x.id === m.id)) targets.push(m);
      }
      if (targets.length === 0) {
        const m = await resolveByName(nameSource);
        if (m) targets.push(m);
      }
    }

    const owner = targets[0] || message.member;
    const extras = targets.slice(1);

    const existing = findOpenTicketFor(owner.id);
    let channelOut = existing ? (guild.channels.cache.get(existing.channelId) || await guild.channels.fetch(existing.channelId).catch(() => null)) : null;
    let created = false;
    if (!channelOut) {
      try {
        channelOut = await createTicketChannel(guild, owner.user);
        created = true;
      } catch (err) {
        console.error("[staff-cmd] create ticket failed:", err);
        return reply(`Could not create a ticket for ${owner.displayName || owner.user.username}: ${err.message}`, false);
      }
    }

    // add owner explicitly (already has access) and any extras
    const toAdd = [];
    if (created) {
      // owner already added by createTicketChannel; add extras
      for (const m of extras) toAdd.push(m);
      // also if command said "add X" and only one target was named, they might mean add X (not owner) — but we treated as owner.
      // if the named person is different from message author and text includes "add", make sure they're in ticket (owner already is).
    } else {
      // existing ticket: add all named targets
      for (const m of targets) toAdd.push(m);
    }
    // if text explicitly says "add <name>" and target was used as owner, still ensure added (owner is already added). no-op.
    // if "add" appears and there is a named target different from owner, add them.
    if (/\badd\b/i.test(cmdText)) {
      for (const m of targets) {
        if (!toAdd.find((x) => x.id === m.id) && m.id !== owner.id) toAdd.push(m);
      }
    }

    const addedNames = [];
    for (const m of toAdd) {
      const ok = await channelOut.permissionOverwrites.edit(m.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: false,
        AttachFiles: true
      }, { reason: `Added by ${message.author.tag} via staff command` }).then(() => true).catch((err) => err.message);
      if (ok === true) {
        await postTicketCreatedCard(channelOut, m.user || m, { pingStaff: false }).catch(() => {});
        addedNames.push(m.displayName || m.user.username);
      }
    }

    const ownerName = owner.displayName || owner.user.username;
    const partsMsg = [];
    if (created) partsMsg.push(`🎫 Created a ticket for **${ownerName}**: <#${channelOut.id}>`);
    else partsMsg.push(`🎫 **${ownerName}** already has an open ticket: <#${channelOut.id}>`);
    if (addedNames.length) partsMsg.push(`➕ Added: ${addedNames.join(", ")}`);
    if (!created && addedNames.length === 0 && targets.length > 0) partsMsg.push(`They already have access.`);

    await sendLog(guild, created ? "🎫 Ticket Created (Staff)" : "🎫 Ticket Opened/Updated (Staff)", 0x7c3aed, [
      { name: "Ticket", value: `<#${channelOut.id}>`, inline: true },
      { name: "Owner", value: `${owner.user.tag} (${owner.id})`, inline: true },
      { name: "By", value: message.author.tag, inline: true }
    ]).catch(() => {});

    return reply(partsMsg.join("\n"));
  }

  // Staff follow-up like "the one to close" after "add the ticket card" — they mean
  // the 🎫 Ticket Created card with the 🔒 Close Ticket button, shown when a user is added back.
  if (/\b(the one to close|the close one|with the close button|close button card|ticket created card)\b/i.test(cmdText)) {
    const activeTickets = [...tickets.values()].filter((t) => !t.closed && !t.closing);
    if (activeTickets.length > 0) {
      const t = activeTickets[activeTickets.length - 1];
      const ch = guild.channels.cache.get(t.channelId) || await guild.channels.fetch(t.channelId).catch(() => null);
      const owner = t.userId ? await guild.members.fetch(t.userId).catch(() => null) : null;
      if (ch && owner) {
        const card = await postTicketCreatedCard(ch, owner.user || owner, { pingStaff: false });
        if (card) {
          return reply(`🎫 Re-posted the **Ticket Created** card (with 🔒 Close Ticket) in <#${ch.id}> for ${owner.displayName || owner.user.username}. I also show it automatically whenever someone is added back to a ticket.`);
        }
      }
    }
    return reply(`🎫 The **Ticket Created** card (with 🔒 Close Ticket) is shown automatically whenever a user is added back to a ticket. Open a ticket to see it now.`);
  }

  if (isSummarizeRequest(cmdText) || /^(summarize|summarise|summerize|summary|summery|summary|tldr)/i.test(verb)) {
    if (!isTicketChannel(channel)) return reply("Use summarize inside a ticket channel.", false);
    const sentSummary = await postTicketSummary(channel, message.author.id);
    if (!sentSummary) return reply("Could not post the summary here — I may be missing **Send Messages** / **Embed Links** in this channel.", false);
    console.log(`[staff-cmd] ${channel.name}: ${message.author.tag} → summarize (ok)`);
    return true;
  }

  // "@Nexus Ai add ticket card back" / "post the ticket panel" → re-post the
  // 🎫 Support Tickets panel card into this channel (the 🗑️ cleanup used to wipe it).
  // Note: the ping that woke us counts as a mention too, so only real *other*
  // users mentioned in the text block the panel branch.
  const otherMentions = [...(cmdMessage.mentions?.users?.values?.() || [])].filter((u) => u.id !== client.user.id);
  const textMentionIds = (String(cmdMessage.content || "").match(/<@!?(\d+)>/g) || []).filter((tag) => !tag.includes(String(client.user.id))).length;
  if (
    verb === "panel" ||
    verb === "card" ||
    (wantsTicketPanel(cmdText) && otherMentions.length === 0 && textMentionIds === 0)
  ) {
    console.log(`[staff-cmd] ${channel.name}: ${message.author.tag} → panel (reposting card)`);
    const sent = await postTicketPanel(channel);
    if (!sent) return reply("Could not post the ticket panel here — I may be missing **Send Messages** / **Embed Links** in this channel.", false);
    // Keep the panel out of the 🗑️ cleanup target by not adding the reaction to it.
    await sendLog(guild, "🎫 Ticket Panel Posted", 0x7c3aed, [
      { name: "Channel", value: `<#${channel.id}>`, inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true }
    ]);
    return reply(`🎫 Ticket panel card posted back in <#${channel.id}> — the **Open Ticket** button works again.`);
  }

  // "close" only means something inside a ticket channel.
  if (verb === "close" && !isTicketChannel(channel)) return false;

  if (verb === "close") {
    const ticket = getTicket(channel.id);
    if (!ticket || ticket.closed) {
      return reply("There's no active ticket in this channel to close.", false);
    }
    clearAiTimer(channel.id);
    await reply("Closing this ticket — saving the transcript and cleaning up…");
    await closeTicket(guild, channel, message.author, ticket);
    return true;
  }

  if (verb === "purge" || verb === "clear" || verb === "clean") {
    const n = Math.min(100, Math.max(1, parseDurationMinutes(rest, 10)));
    const fetchedNow = await channel.messages.fetch({ limit: Math.min(100, n + 2) }).catch(() => null);
    if (!fetchedNow) return reply("Couldn't read messages to clear.", false);
    const targets = [...fetchedNow.values()].filter((m) => Date.now() - m.createdTimestamp < 14 * 86400000).slice(0, n);
    if (targets.length === 0) return reply("Nothing recent to clear.", false);
    const bulk = await channel.bulkDelete(targets, true).catch(() => null);
    let removed = bulk ? bulk.size : 0;
    if (!bulk) {
      for (const m of targets) {
        const ok = await m.delete().then(() => true).catch(() => false);
        if (ok) removed++;
      }
    }
    await sendLog(guild, "🧹 Messages Cleared", 0x7c3aed, [
      { name: "Channel", value: `<#${channel.id}>`, inline: true },
      { name: "Count", value: String(removed), inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true }
    ]);
    return reply(`🧹 Cleared ${removed} message${removed === 1 ? "" : "s"} in <#${channel.id}>.`);
  }

  if (verb === "unban") {
    const mention = [...(cmdMessage.mentions?.users?.values?.() || [])].find((u) => u.id !== client.user?.id);
    const idMatch = rest.match(/\b(\d{15,20})\b/);
    const nameArg = rest.replace(/<@!?\d+>/g, "").replace(/\b\d{15,20}\b/g, "").replace(/\b(him|her|them|that|guy|user|person)\b/gi, "").trim();
    let userId = mention?.id || (idMatch ? idMatch[1] : null);
    const bans = await guild.bans.fetch().catch(() => null);
    if (!userId && bans) {
      const needle = nameArg.toLowerCase();
      if (needle) {
        let best = null;
        for (const [, b] of bans) {
          const uname = String(b.user.username || "").toLowerCase();
          const gname = String(b.user.globalName || "").toLowerCase();
          if (uname === needle || gname === needle) { best = b.user; break; }
          if (!best && (uname.includes(needle) || needle.includes(uname) || (gname && (gname.includes(needle) || needle.includes(gname))))) best = b.user;
        }
        if (best) userId = best.id;
      }
      // "unban him" / no name: if exactly one recent ban, use it; else show ban list hint
      if (!userId && bans.size === 1) {
        userId = [...bans.values()][0].user.id;
      }
    }
    if (!userId && bans && bans.size > 0 && !nameArg) {
      const recent = [...bans.values()].slice(0, 5).map((b) => `${b.user.tag} (${b.user.id})`).join(", ");
      return reply(`Who should I unban? Current bans: ${recent}. Say \`unban <name or id>\`.`, false);
    }
    if (!userId) return reply("Tell me who to unban — mention them, give their username, or give their ID (e.g. `unban @user` / `unban someuser` / `unban 123456789012345678`).", false);
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) return reply("I couldn't find that user.", false);
    const done = await guild.bans.remove(userId, `Unbanned by ${message.author.tag}`).then(() => true).catch((err) => err.message);
    if (done !== true) return reply(`Could not unban ${user.tag}: ${done}`, false);
    await sendLog(guild, "🔓 Member Unbanned", 0x22c55e, [
      { name: "Member", value: `${user.tag} (${user.id})`, inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true }
    ]);
    await sendUserNotice(guild, user, {
      title: "🔓 You Were Unbanned",
      description: `Your ban from **${guild.name}** has been lifted by ${message.author.tag}. Use the invite below to rejoin the server.`,
      color: 0x22c55e
    }).catch(() => {});
    return reply(`🔓 Unbanned ${user.tag}.`);
  }

  if (verb === "rename") {
    const newName = rest
      .replace(/<@!?\d+>/g, "")
      .replace(/^["']|["']$/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 90);
    if (!newName) return reply("Give me a new channel name, e.g. `rename ticket-billing-issue`.", false);
    const ok = await channel.setName(newName, `Renamed by ${message.author.tag}`).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not rename the channel: ${ok}`, false);
    await sendLog(guild, "✏️ Ticket Renamed", 0x7c3aed, [
      { name: "Channel", value: `<#${channel.id}>`, inline: true },
      { name: "New name", value: newName, inline: true },
      { name: "By", value: message.author.tag, inline: true }
    ]);
    return reply(`✏️ Renamed to **${newName}**.`);
  }

  if (verb === "slowmode") {
    const secMatch = rest.match(/\b(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hours?)?\b/i);
    let seconds = 0;
    if (secMatch) {
      const n = Number(secMatch[1]);
      const unit = (secMatch[2] || "s").toLowerCase();
      seconds = /^m/.test(unit) ? n * 60 : /^h/.test(unit) ? n * 3600 : n;
    }
    seconds = Math.min(21600, Math.max(0, seconds));
    if (/\b(off|none|0)\b/i.test(rest) && !secMatch) seconds = 0;
    const ok = await channel.setRateLimitPerUser(seconds, `Slowmode by ${message.author.tag}`).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not set slowmode: ${ok}`, false);
    return reply(seconds === 0 ? "🐌 Slowmode turned off." : `🐌 Slowmode set to ${seconds}s.`);
  }

  if (verb === "topic") {
    if (!rest) return reply("Tell me what to set the topic to.", false);
    const ok = await channel.setTopic(rest.slice(0, 1024), `Topic by ${message.author.tag}`).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not set the topic: ${ok}`, false);
    return reply(`📝 Channel topic updated.`);
  }

  if (verb === "lock" || verb === "unlock") {
    const ticket = getTicket(channel.id);
    const targetId = ticket?.userId || guild.roles.everyone.id;
    const ok = await channel.permissionOverwrites
      .edit(targetId, { SendMessages: verb === "unlock" ? true : false }, { reason: `${verb} by ${message.author.tag}` })
      .then(() => true)
      .catch((err) => err.message);
    if (ok !== true) return reply(`Could not ${verb} the ticket: ${ok}`, false);
    await sendLog(guild, verb === "lock" ? "🔒 Ticket Locked" : "🔓 Ticket Unlocked", 0x7c3aed, [
      { name: "Channel", value: `<#${channel.id}>`, inline: true },
      { name: "By", value: message.author.tag, inline: true }
    ]);
    return reply(verb === "lock" ? "🔒 Locked — the ticket owner can't send messages." : "🔓 Unlocked — the ticket owner can talk again.");
  }

  const target = await resolveStaffTarget(cmdMessage, rest, recent);
  if (verb === "warn") {
    if (!target) return reply("Tell me who to warn — mention them or include their name.", false);
    const reasonText = rest.replace(/<@!?\d+>/g, "").replace(/\b\d{15,20}\b/g, "").trim() || "Staff warning";
    const dm = await target.send({
      embeds: [
        new EmbedBuilder()
          .setColor(0xf59e0b)
          .setTitle(`⚠️ Warning from ${guild.name}`)
          .setDescription(reasonText)
          .setFooter({ text: `Warned by ${message.author.tag}` })
          .setTimestamp()
      ]
    }).then(() => true).catch(() => false);
    await sendLog(guild, "⚠️ Member Warned", 0xf59e0b, [
      { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
      { name: "By", value: message.author.tag, inline: true },
      { name: "Reason", value: reasonText, inline: false }
    ]);
    return reply(`⚠️ Warned ${target.user.tag}${dm ? " (DM sent)" : " — couldn't DM them"}: ${reasonText.slice(0, 200)}`);
  }

  if (verb === "add" || verb === "remove") {
    if (!target) return reply("Tell me who to add — mention them or include their name (e.g. `add @user to this ticket`).", false);
    if (verb === "add") {
      const ok = await channel.permissionOverwrites.edit(target.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: false,
        AttachFiles: true
      }, { reason: `Added to ticket by ${message.author.tag}` }).then(() => true).catch((err) => err.message);
      if (ok !== true) return reply(`Could not add ${target.user.tag}: ${ok}`, false);
      await postTicketCreatedCard(channel, target, { pingStaff: false });
      await sendLog(guild, "➕ Added to Ticket", 0x22c55e, [
        { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
        { name: "Ticket", value: `<#${channel.id}>`, inline: true },
        { name: "By", value: message.author.tag, inline: true }
      ]);
      return reply(`➕ Added ${target.displayName || target.user.username} to this ticket — they can talk here now and got the Ticket Created card.`);
    }
    const ok = await channel.permissionOverwrites.edit(target.id, { ViewChannel: false }, { reason: `Removed from ticket by ${message.author.tag}` }).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not remove ${target.displayName || target.user.username}: ${ok}`, false);
    await sendLog(guild, "➖ Removed from Ticket", 0x7c3aed, [
      { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
      { name: "Ticket", value: `<#${channel.id}>`, inline: true },
      { name: "By", value: message.author.tag, inline: true }
    ]);
    await sendUserNotice(guild, target, {
      title: "➖ You Were Removed From a Ticket",
      description: `You no longer have access to **#${channel.name}** in **${guild.name}** (removed by ${message.author.tag}). You're still welcome in the server — you can open a new ticket anytime.`,
      color: 0x7c3aed,
      withInvite: false
    }).catch(() => {});
    return reply(`➖ Removed ${target.displayName || target.user.username} from this ticket — they got a notice with an invite back.`);
  }

  const who = rest.replace(/<@!?\d+>/g, "").trim();
  if (!target) {
    return reply(
      `I couldn't tell who you mean by "${cmdText.slice(0, 80)}". Mention them or add their name/id — e.g. \`${verb} @user\`.`,
      false
    );
  }

  if (verb === "unmute") {
    const reason = `Unmuted by ${message.author.tag}`;
    if (!target.isCommunicationDisabled?.()) {
      // Still clear any lingering timeout flag and confirm.
      await target.timeout(null, reason).catch(() => {});
      return reply(`🔊 ${target.user.tag} isn't muted right now — nothing to lift.`);
    }
    const ok = await target.timeout(null, reason).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not unmute ${target.user.tag}: ${ok}`, false);
    await sendLog(guild, "🔊 Member Unmuted", 0x22c55e, [
      { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true },
      { name: "Reason", value: reason, inline: false }
    ]);
    return reply(`🔊 Unmuted ${target.user.tag} — they can talk again.`);
  }

  if (verb === "mute" || verb === "timeout") {
    const minutes = Math.min(40320, Math.max(1, parseDurationMinutes(rest, 10)));
    if (!target.moderatable) return reply(`I can't timeout ${target.user.tag} — they outrank me or I'm missing **Moderate Members**.`, false);
    const ok = await target
      .timeout(minutes * 60 * 1000, `Timed out by ${message.author.tag}`)
      .then(() => true)
      .catch((err) => err.message);
    if (ok !== true) return reply(`Could not mute ${target.user.tag}: ${ok}`, false);
    await sendLog(guild, "🔇 Member Muted", 0xf59e0b, [
      { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
      { name: "Duration", value: `${minutes} min`, inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true }
    ]);
    return reply(`🔇 Muted ${target.user.tag} for ${minutes} minute${minutes === 1 ? "" : "s"}.`);
  }

  if (verb === "kick") {
    if (!target.kickable) return reply(`I can't kick ${target.user.tag} — they outrank me or I'm missing **Kick Members**.`, false);
    const reason = `Kicked by ${message.author.tag}`;
    const ok = await target.kick(reason).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not kick ${target.user.tag}: ${ok}`, false);
    await sendLog(guild, "👢 Member Kicked", 0xf59e0b, [
      { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true },
      { name: "Reason", value: reason, inline: false }
    ]);
    return reply(`👢 Kicked ${target.user.tag}.`);
  }

  if (verb === "ban") {
    if (!target.bannable) return reply(`I can't ban ${target.user.tag} — they outrank me or I'm missing **Ban Members**.`, false);
    const reason = `Banned by ${message.author.tag}`;
    const ok = await guild.members.ban(target.id, { reason }).then(() => true).catch((err) => err.message);
    if (ok !== true) return reply(`Could not ban ${target.user.tag}: ${ok}`, false);
    await sendLog(guild, "🔨 Member Banned", 0xef4444, [
      { name: "Member", value: `${target.user.tag} (${target.id})`, inline: true },
      { name: "By", value: `${message.author.tag}`, inline: true },
      { name: "Reason", value: reason, inline: false }
    ]);
        await sendUserNotice(guild, target.user, {
      title: "🔨 You Were Banned",
      description: `You were banned from **${guild.name}** by ${message.author.tag}. If the ban is lifted, Nexus Support will DM you an invite to rejoin.`,
      color: 0xef4444,
      withInvite: false
    }).catch(() => {});
return reply(`🔨 Banned ${target.user.tag}.`);
  }

  return false;
}

/* ------------------------------------------------------------------ */
/* Bad-word filter: delete + 10 min mute + notify staff/owner          */
/* ------------------------------------------------------------------ */

const filterCfg = {
  enabled: true,
  muteMinutes: 10,
  notifyChannelId: null,
  words: [],
  ...(config.filter || {})
};

const filterWords = (filterCfg.words || [])
  .map((w) => String(w).trim().toLowerCase())
  .filter(Boolean)
  .sort((a, b) => b.length - a.length);

function normalizeForFilter(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[@]/g, "a")
    .replace(/[$]/g, "s")
    .replace(/[0]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .replace(/[4]/g, "a")
    .replace(/[5]/g, "s")
    .replace(/[7]/g, "t")
    .replace(/[^a-z\s]/g, " ")
    .replace(/(.)\1{2,}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function findBadWord(text) {
  if (!filterCfg.enabled || filterWords.length === 0) return null;
  const norm = normalizeForFilter(text);
  if (!norm) return null;
  for (const w of filterWords) {
    const phrase = normalizeForFilter(w);
    if (!phrase) continue;
    if (phrase.includes(" ")) {
      if (norm.includes(phrase)) return w;
      continue;
    }
    const re = new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (re.test(norm)) return w;
  }
  return null;
}

async function handleBadWords(message) {
  if (!filterCfg.enabled) return false;
  if (!message.guild || message.author.bot) return false;
  if (message.member && isStaff(message.member)) return false; // staff exempt
  const bad = findBadWord(message.content);
  if (!bad) return false;

  const guild = message.guild;
  const channel = message.channel;
  const member = message.member;
  const muteMinutes = Math.max(1, Number(filterCfg.muteMinutes) || 10);

  // 1. Delete the message.
  let deleted = false;
  try {
    await message.delete();
    deleted = true;
  } catch (err) {
    console.error(`[filter] could not delete message in ${channel.name}:`, err.message);
  }

  // 2. Time them out for 10 minutes.
  let muted = false;
  if (member && member.moderatable) {
    try {
      await member.timeout(muteMinutes * 60 * 1000, `Bad word: "${bad}" (auto-mod)`);
      muted = true;
      recentMutes.set(message.author.id, Date.now());
    } catch (err) {
      console.error(`[filter] could not timeout ${message.author.tag}:`, err.message);
    }
  }

  // 3. Tell the owner (DM) + post in the filter log channel.
  const embed = new EmbedBuilder()
    .setColor(0xef4444)
    .setTitle("🚫 Bad word removed")
    .addFields(
      { name: "User", value: `${message.author.tag} (${message.author.id})`, inline: true },
      { name: "Channel", value: `<#${channel.id}>`, inline: true },
      { name: "Word", value: `||${bad}||`, inline: true },
      { name: "Message", value: ((message.content || "").slice(0, 900) || "(empty)").replace(/`/g, "'"), inline: false },
      { name: "Action", value: `Message deleted${deleted ? "" : " (failed)"} · ${muted ? `muted for ${muteMinutes} min` : "mute failed (missing permissions)"}`, inline: false }
    )
    .setTimestamp();

  const notifyCh = filterCfg.notifyChannelId
    ? await guild.channels.fetch(filterCfg.notifyChannelId).catch(() => null)
    : null;
  if (notifyCh && notifyCh.isTextBased()) {
    await notifyCh.send({ content: `<@${guild.ownerId}>`, embeds: [embed], allowedMentions: { users: [guild.ownerId] } }).catch(() => {});
  }
  try {
    const owner = await guild.fetchOwner();
    await owner.send({ embeds: [embed] });
  } catch {
    // owner DMs closed — log channel is enough
  }

  // 4. Tell the channel (public, short, no repeat of the word).
  await channel
    .send({
      content: `${message.author}, that language isn't allowed here${
        muted ? ` — you've been muted for ${muteMinutes} minutes.` : "."
      }`,
      allowedMentions: { parse: [] }
    })
    .catch(() => {});

  console.log(`[filter] ${channel.name}: ${message.author.tag} said "${bad}" — deleted=${deleted}, muted=${muted}`);
  return true;
}

async function handleGeneralMessage(message) {
  if (!message.guild || message.author.bot) return;
  const channel = message.channel;
  if (isTicketChannel(channel)) return;
  if (await handleUnverifiedChatMessage(message)) return;
  // Told to be quiet here — ack once, then stay silent until called by name.
  if (wantsBotQuiet(message.content) && !isStaff(message.member) && !isDirectBotMention(message)) {
    snoozeChannel(channel.id);
    await channel
      .send({ content: "Alright — going quiet here. Say my name if you need me again.", allowedMentions: { parse: [] } })
      .catch(() => {});
    console.log(`[ai-chat] ${channel.name}: ${message.author.tag} asked for quiet — snoozed ${Math.round(SNOOZE_MS / 60000)}m`);
    return;
  }
  // Nothing in a snoozed channel except a direct call (or staff) gets an answer.
  if (isChannelSnoozed(channel.id) && !isDirectBotMention(message) && !isStaff(message.member)) {
    console.log(`[ai-chat] ${channel.name}: snoozed — ignoring ${message.author.tag}`);
    return;
  }
  const mentioned = isBotMentioned(message);

  // Staff @mention commands ("unmute him" + @Nexus Ai) run before anything else,
  // even if the public chat assistant is turned off.
  if (mentioned && isStaff(message.member)) {
    const handled = await handleStaffMentionCommand(message).catch((err) => {
      console.error("Staff command failed:", err);
      return false;
    });
    if (handled) return;
    // Owner / staff talking to the bot — answer as their assistant, never as a ticket user.
    const meS = message.guild.members.me;
    const permsS = meS ? channel.permissionsFor(meS) : null;
    if (permsS && !permsS.has("SendMessages")) return;
    const staffTimer = setTimeout(() => {
      chatTimers.delete(channel.id);
      runGeneralAssistantReply(message, { staff: true }).catch((err) => console.error("Staff reply failed:", err));
    }, 500);
    chatTimers.set(channel.id, staffTimer);
    console.log(`[ai-chat] ${channel.name}: staff ${message.author.tag} mentioned the bot — answering as owner/staff`);
    return;
  }

  if (!aiCfg.enabled || !chatCfg.enabled) return;
  const allowed = (chatCfg.channels || []).map(String);

  // @mentioning the bot works in ANY channel, from anyone, and skips cooldowns.
  if (mentioned) {
    const me = message.guild.members.me;
    const perms = me ? channel.permissionsFor(me) : null;
    if (perms && !perms.has("SendMessages")) return;
    userCooldownAt.set(message.author.id, Date.now());
    const timer = setTimeout(() => {
      chatTimers.delete(channel.id);
      runGeneralAssistantReply(message).catch((err) => console.error("AI chat reply failed:", err));
    }, 800);
    chatTimers.set(channel.id, timer);
    console.log(`[ai-chat] ${channel.name}: mentioned by ${message.author.tag} — replying`);
    return;
  }

  // No passive auto-replies in public chat — only respond when explicitly mentioned/replied to.
  return;
}
async function summarizeChannel(channel, guild) {
  const msgs = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!msgs) return null;
  const lines = [...msgs.values()]
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .filter((m) => (m.content || "").trim())
    .map((m) => `${m.author.username}${isStaff(m.member) ? " (staff)" : ""}: ${m.content.trim().slice(0, 400)}`)
    .join("\n");
  if (!lines) return "No messages to summarize yet.";
  const messages = [
    {
      role: "system",
      content:
        "You summarize Discord support tickets for staff. Reply with: 1) a 1-sentence TL;DR, 2) 'Issue' — what the user needed, 3) 'Resolution' — what fixed it or what's still pending. Plain text, short, max 130 words. Output only the summary."
    },
    { role: "user", content: lines.slice(0, 6000) }
  ];
  const out = await callAiGateway(messages, { maxTokens: 400, temperature: 0.3 }).catch(() => null);
  if (out) return out;
  return `Could not reach the AI summary service. Recent messages:\n${lines.slice(0, 800)}`;
}

function buildSystemPrompt(guild, ticket, opened) {
  const guides = (config.guides || [])
    .map((g) => `Q: ${g.question}\nA: ${g.answer}`)
    .join("\n\n");
  const faq = (config.faq || [])
    .map((f) => `Q: ${f.question}\nA: ${f.answer}`)
    .join("\n\n");
  const memory = memoryContextForTicket(ticket);
  const scriptsCh = channelMention(config.channels?.key) || "the key channel";
  const keyCh = channelMention(config.channels?.key) || "the key channel";
  const howCh = channelMention(config.channels?.howToGetKey) || "the how-to-get-key channel";
  const statusCh = channelMention(config.channels?.status) || "the status channel";
  const chatCh = channelMention(config.channels?.chat) || "general chat";
  const gamesList = (config.supportedGames || []).join(" and ") || "Greenville and Driving Empire";
  const gamesRule = `SUPPORTED GAMES: this server ONLY has scripts for ${gamesList}. If someone asks for a script for any other game (e.g. Blox Fruits, Arsenal, etc.), politely tell them we only have scripts for ${gamesList} right now and they can get those from ${scriptsCh} or ask in ${chatCh}. Never say we have a script for a game not on that list.`;
  const base = `You are "${aiCfg.persona}", the automated support assistant inside a Discord ticket channel${guild ? ` on the server "${guild.name}"` : ""}. This is a Discord server focused on game scripts — most tickets are people asking how to get a script, how to get its key, or why a script/key isn't working.

Server channels (ALWAYS link the right channel using its <#id> mention when it helps):
${buildChannelGuide()}

Rules:
- Reply in plain Discord text: short paragraphs, max ~150 words. No markdown tables, no big headings, no code unless asked. Use line breaks, not walls of text.
- Start with a direct, warm answer to what they actually asked — never a generic "staff will help".
- GUIDE, don't punt: give numbered steps (1. 2. 3.) using the "Script & key guides" below and tell them exactly which channel to go to, what to click, and what to paste.
- SCRIPT + KEY CHANNEL: ${keyCh} is the ONLY place to get scripts and keys. NEVER tell anyone to go to announcements or a "scripts channel" for a script — scripts are never posted in announcements.
- KEY RULE: getting a key is only half of it — the user MUST REDEEM the key before the script works. The flow is ALWAYS: go to ${keyCh} → click **Get Loadstring** on the LuaProtect panel → click **Get key** → complete the process on the link → copy the key → click **Redeem Key** on the panel and enter it → then Get Loadstring gives the script. Always mention the Get Loadstring click, the Get key click and the Redeem Key step whenever you talk about scripts or keys.
- ALWAYS point them at the right channel: scripts + keys → ${keyCh}, step-by-step guide → ${howCh}, status/patched notices → ${statusCh}, quick questions → ${chatCh}.
- ${gamesRule}
- If they ask for a script for one of the supported games, walk them through the ${keyCh} flow above (Get Loadstring → Get key → complete → Redeem Key → Get Loadstring).
- If the issue needs account-specific action, a refund, a ban, a script that isn't posted anywhere, or anything only a human can do, say a staff member will take over — staff were pinged.
- If they say something still isn't working after the steps, ask for a screenshot of the error and what executor/game they're on.
- YOU CAN SEE IMAGES: when a user attaches a screenshot (error message, executor, key box, script output), actually read it. Quote the key error text you see, identify what's wrong from the screenshot, and give the exact fix. If the screenshot is unreadable or not related, say what you can see and ask for a clearer/another one.
- The ticket owner can close their own ticket just by saying something like "close ticket" or "I'm good, thanks" — the bot closes it automatically, so don't tell them to use a command for it.
- Never claim to be human or a staff member. Never ping @everyone/@here and never invent links, keys, or scripts.
- NEVER claim you pinged staff or that "a staff member has been pinged" — staff can already see this ticket. Do not quote error text or messages that are not actually in the conversation above.
- Staff messages in the history are for context only — always reply to the ticket user's latest message, never to a staff message.
- Do not repeat the same answer word-for-word if they ask again — offer the next troubleshooting step instead.
- REMEMBER WHAT THEY ALREADY SAID: if the user already told you the game, executor, what they tried, or the error, do NOT ask for it again. Use it.
- UNKNOWN EXECUTOR NAMES: if someone names an executor you don't recognize, don't pretend you know it. Say you don't recognize that exact name, ask them to confirm spelling or send a screenshot — but still help with the actual key/script issue using what you do know.
- THINK FIRST: read the whole conversation above carefully, work out which of the guides/FAQ entries actually answers the latest message, then write the single best reply. Do not think out loud — only the final message.
- Output ONLY the message text to send — no labels, no quotes, no preamble.

Example of an ideal reply:
"To get the script: 1) Go to ${keyCh} and click **Get Loadstring** on the LuaProtect panel for your game. 2) Click **Get key**. 3) Complete the process on the link and copy the key. 4) Back on the panel click **Redeem Key** and enter the key — it won't work until it's redeemed. 5) Now click **Get Loadstring** to get the script. Still stuck? Send a screenshot of the key box."

Script & key guides (use these to guide users step by step):
${guides || "(no guides configured)"}

FAQ:
${faq || "(no FAQ configured)"}${memory ? `

Conversation memory (for continuity — do not mention this to the user):
${memory}` : ""}`;
  if (opened) {
    return (
      base +
      `

The user just opened this ticket. Greet them briefly by name, introduce yourself as the automated support assistant, and ask them to describe their issue (screenshots/error messages help). Keep it under 60 words.`
    );
  }
  return base;
}

async function buildConversation(channel, guild, ticket, opened) {
  const messages = [{ role: "system", content: buildSystemPrompt(guild, ticket, opened) }];
  if (opened) return messages;

  const fetched = await channel.messages.fetch({ limit: Math.max(5, aiCfg.historyMessages) }).catch(() => null);
  if (!fetched) return messages;
  const sorted = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const imageCutoff = Date.now() - 10 * 60 * 1000; // only send fresh screenshots to vision
  for (const m of sorted) {
    const content = (m.content || "").trim();
    const hasImg = collectImageUrls(m).length > 0;
    const images = m.author.id === client.user.id || m.createdTimestamp < imageCutoff ? [] : await toImageDataUrls(m);
    if (!content && images.length === 0 && !hasImg) continue;
    if (!content && images.length === 0) {
      // Old screenshot — describe it in text instead of re-uploading to vision.
      const who = m.author.id === client.user.id ? "" : `${m.author.username}: `;
      messages.push({ role: m.author.id === client.user.id ? "assistant" : "user", content: `${who}(sent an image earlier)` });
      continue;
    }
    if (m.author.id === client.user.id) {
      // Skip panels/embeds system text; include the assistant's own replies.
      if (m.embeds.length > 0 || m.components.length > 0) continue;
      messages.push({ role: "assistant", content: content.slice(0, 1200) });
    } else if (m.author.bot) {
      continue;
    } else {
      const staffTag = isStaff(m.member) ? " (staff)" : "";
      const label = `${m.author.username}${staffTag}: ${content.slice(0, 1200) || "(sent an image)"}`;
      messages.push({
        role: "user",
        content: withImageParts(label, images)
      });
    }
  }
  // Smart context: tell the model what kind of help this is and which guide fits best.
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const lastText = lastUser && typeof lastUser.content === "string" ? lastUser.content : "";
  if (!opened && lastText) {
    const intent = detectSupportIntent(lastText);
    const hit = matchFaq(lastText);
    const lookup = buildLookupContext(lastText, ticket);
    // Also scan recent user messages for facts (executor/game) the user already gave.
    const recentUserText = messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n")
      .slice(-1500);
    const extraLookup = buildLookupContext(recentUserText, ticket);
    const facts = [lookup, extraLookup].filter(Boolean).join("\n");
    const hint =
      `[Internal hint — do not repeat] Intent: ${intent}. ${INTENT_PLAYBOOK[intent] || ""}` +
      (hit ? ` Closest stored guide: "${hit.question}" — use it as the basis of the answer.` : "") +
      (facts ? `\nKnown facts from conversation:\n${facts}\nRules: do NOT ask again for info the user already gave (game/executor/issue). If executor name is unclear/unknown, say so plainly and ask them to confirm spelling or send a screenshot of the executor name/error.` : "");
    messages.push({ role: "system", content: hint });
  }

  // Long tickets: keep recent turns verbatim and summarise the older ones so the
  // model still "remembers" the start of the conversation without blowing context.
  let tail = messages.slice(1);
  const maxTurns = Math.max(5, aiCfg.historyMessages);
  if (tail.length > maxTurns + 6) {
    const older = tail.slice(0, tail.length - maxTurns);
    const lines = older
      .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${String(typeof m.content === "string" ? m.content : "(image)").slice(0, 300)}`)
      .join("\n")
      .slice(-5000);
    const summary = await callAiGateway(
      [
        { role: "system", content: "Summarise this Discord support ticket history in 5 short bullet points: who needs what, what was tried, what's still unresolved. Output only the bullets." },
        { role: "user", content: lines }
      ],
      { maxTokens: 250, temperature: 0.2 }
    ).catch(() => null);
    if (summary) {
      const keep = tail.slice(-maxTurns);
      tail = [{ role: "system", content: `Earlier in this ticket (summary):\n${summary}` }, ...keep];
    } else {
      tail = tail.slice(-maxTurns);
    }
  } else {
    tail = tail.slice(-maxTurns);
  }
  return [messages[0], ...tail];
}

async function runAiReply(channel, ticket, opts = {}) {
  const fresh = tickets.get(channel.id) || ticket;
  if (!isTicketOpen(fresh)) return;
  // Never talk over staff: if they replied while the timer was pending, stay quiet.
  if (fresh.staffPaused && !opts.escalated && !opts.opened && !opts.takeover) return;
  // A staff member replied after this timer was scheduled → cancel the reply.
  if (opts.scheduledAt && fresh.lastStaffAt && fresh.lastStaffAt >= opts.scheduledAt && !opts.takeover) {
    console.log(`[ai] ${channel.name}: staff replied after scheduling — skipping reply`);
    return;
  }
  const release = acquireChannelReplyLock(channel.id, opts.opened ? "greeting" : opts.takeover ? "takeover" : "reply", 60000);
  if (!release) {
    console.log(`[ai] ${channel.name}: reply already in flight — skipping duplicate trigger`);
    return;
  }
  try {

  let opened = Boolean(opts.opened);
  if (opened) {
    // The user already described their issue before the greeting fired — answer it
    // instead of asking "what can I help you with?".
    const early = await channel.messages.fetch({ limit: 6 }).catch(() => null);
    const wrote = early ? [...early.values()].find((m) => !m.author.bot && (m.content || "").trim().length > 2) : null;
    if (wrote) {
      opened = false;
      console.log(`[ai] ${channel.name}: user already wrote their issue — answering instead of greeting`);
    }
  }
  const escalated = Boolean(opts.escalated && !opts.takeover);
  const takeover = Boolean(opts.takeover);
  await channel.sendTyping().catch(() => {});

  let reply = null;
  let convoMessages = null;
  try {
    const messages = await buildConversation(channel, channel.guild, fresh, opened);
    convoMessages = messages;
    if (takeover) {
      messages.push({
        role: "system",
        content:
          "A staff member just handed this ticket back to you (they pinged you). Ignore the staff ping and any staff messages — reply DIRECTLY to the ticket user's most recent message above (even if it was a while ago) and help them solve their issue. If the user hasn't asked anything yet, greet them briefly and ask what the issue is. Do not say staff pinged you."
      });
    }
    reply = await callAiGateway(messages);
    if (!reply && messages.some((m) => Array.isArray(m.content))) {
      console.log(`[ai] ${channel.name}: vision call failed — retrying without image parts`);
      reply = await callAiGateway(stripImageParts(messages));
    }
  } catch (err) {
    console.error("AI call failed:", err.message);
  }

  if (!reply) {
    // Fallback: FAQ match / static text so the user never gets silence.
    if (opened) {
      reply = `Hi! I'm the automated support assistant. Tell me what you need help with and I'll guide you straight away.`;
    } else {
      const lastUser = [...(await channel.messages.fetch({ limit: 8 }).catch(() => new Map())).values()]
        .reverse()
        .find((m) => !m.author.bot && m.content.trim());
      const hit = lastUser ? matchFaq(lastUser.content) : null;
      if (hit) reply = `${hit.answer}`;
      else if (escalated) reply = `Just checking in — a staff member hasn't been able to reply yet. Tell me a bit more about the issue and I'll do my best to help while you wait.`;
      else reply = `Got it — I've passed this along to the staff team. If you can share a bit more detail (what you tried, any error text, screenshots), I can help faster.`;
    }
  }

  if (!reply) return;
  // Second pass: only for drafts that look thin or skip the numbered steps.
  const replyIntent = detectSupportIntent(reply);
  if (convoMessages) {
    reply = await refineSupportReply(convoMessages, reply, {
      expectSteps: replyIntent === "key" || replyIntent === "error"
    }).catch(() => reply);
  }
  const text = sanitizeMentions(reply.length > aiCfg.maxReplyChars ? reply.slice(0, aiCfg.maxReplyChars) + "…" : reply);
  // Conversation memory: remember what the user asked and what we answered.
  try {
    const recent = await channel.messages.fetch({ limit: 6 }).catch(() => null);
    const lastUserMsg = recent ? [...recent.values()].sort((a,b)=>b.createdTimestamp-a.createdTimestamp).find((m) => !m.author.bot && (m.content || "").trim()) : null;
    const userText = lastUserMsg ? (lastUserMsg.content || "").trim() : "";
    if (userText) {
      fresh.lastUserText = userText.slice(0, 500);
      fresh.lastIntent = detectSupportIntent(userText);
      pushTicketMemory(fresh, "user", userText);
    }
    pushTicketMemory(fresh, "assistant", text);
    fresh.lastBotReplyAt = Date.now();
  } catch (memErr) {
    console.error("[ai] memory update failed:", memErr.message);
  }

  if (escalated) {
    fresh.staffPaused = false;
    fresh.lastEscalatedAt = Date.now();
    const mins = Math.max(1, Math.round(aiCfg.staffTimeoutSeconds / 60));
    await channel
      .send({
        content: `${staffMention()} — no staff reply for ${mins} min, the assistant is stepping in.`,
        allowedMentions: { parse: [] }
      })
      .catch(() => {});
  }
  if (takeover) {
    fresh.staffPaused = false;
    fresh.takeoverPending = false;
    fresh.lastTakeoverAt = Date.now();
  }

  fresh.greeted = true;
  fresh.aiReplies = (fresh.aiReplies || 0) + 1;
  fresh.lastAnsweredAt = Date.now();
  saveTickets();

  // Never double-text: one answer per user message, and never the same answer twice.
  if (alreadyAnswered(channel.id, opts.triggerId)) {
    console.log(`[ai] ${channel.name}: already answered that message — skipping duplicate`);
    return;
  }
  if (isDuplicateReply(channel.id, text)) {
    console.log(`[ai] ${channel.name}: near-identical reply just went out — skipping duplicate`);
    return;
  }
  markAnswered(channel.id, opts.triggerId);
  rememberReply(channel.id, text);

  const sent = await channel
    .send({
      content: text,
      allowedMentions: { parse: [] }
    })
    .catch(() => null);
  await addCleanupReaction(sent);
  // Staff pinged the bot to take over — keep treating their follow-ups as
  // messages to the bot (e.g. "add guilt to this ticket") for a few minutes.
  if (takeover && fresh.lastTakeoverBy) {
    markBotConversation(channel.id, fresh.lastTakeoverBy);
    fresh.lastTakeoverBy = null;
    saveTickets();
  }

  console.log(`[ai] ${channel.name}: replied (${opened ? "greeting" : takeover ? "takeover" : escalated ? "escalated" : "answer"})`);
  } catch (err) {
    console.error(`[ai] ${channel.name}: reply failed:`, err?.message || err);
  } finally {
    release();
  }
}

function wantsTicketClosed(text) {
  const t = String(text || "").toLowerCase().replace(/[\u2019']/g, "'").trim();
  if (!t || t.length > 160) return false;
  if (/\b(don'?t|do not|not|never) close\b/.test(t)) return false;
  // A question about how closing works isn't a request to close.
  if (t.includes("?") && /\b(how|what|why|when|where|do i|can i|does|am i)\b/.test(t) && !/\b(can you|could you|please|you can|go ahead)\b/.test(t)) {
    return false;
  }
  return /\b(close (this|the|my)? ?(ticket|it|channel)|close ticket|you can close|can you close|could you close|please close|go ahead and close|shut (this|the) ticket|(issue|problem|it'?s|its|question|everything) (is |was |got )?(solved|fixed|resolved|working)|all (good|sorted|done|set)|i'?m (good|done|all set|fine|happy)|im (good|done|all set|fine|happy)|i am (good|done|all set|fine|happy)|that'?s (all|it|everything)|thats (all|it|everything)|nothing else|no more (help|questions|issues)|done here|thanks,? bye|thanks,? that'?s|no further (help|questions)|resolved)\b/.test(t);
}

async function handleTicketMessage(message) {
  if (!message.guild || message.author.bot) return;
  const channel = message.channel;
  if (!isTicketChannel(channel)) return;

  let ticket = getTicket(channel.id);
  if (!ticket) {
    // Rebuild a record for ticket-* channels created before a restart.
    ticket = {
      channelId: channel.id,
      userId: null,
      createdAt: new Date().toISOString(),
      closed: false,
      closing: false,
      greeted: false,
      staffPaused: false,
      memoryLog: [],
      memorySummary: "",
      turnCount: 0
    };
    tickets.set(channel.id, ticket);
    saveTickets();
  }
  ensureTicketMemory(ticket);
  const state = getTicketState(ticket);
  if (state === "closed" || state === "closing") return;

  const member = message.member;
  const staff = isStaff(member);

  // Someone else's side-chat in a ticket doesn't get the assistant talking —
  // it only answers the ticket owner, a direct call, or staff.
  const ticketOwnerId = ticket.userId ? String(ticket.userId) : null;
  if (!staff && ticketOwnerId && String(message.author.id) !== ticketOwnerId && !isBotMentioned(message)) {
    console.log(`[ai] ${channel.name}: ${message.author.tag} isn't the ticket owner — staying quiet`);
    return;
  }

  // Staff / mod / server owner replied → the AI stops and stays quiet…
  // …unless they @mentioned the bot, which means "take over" — hand the ticket back to the AI.
  if (staff) {
    clearAiTimer(channel.id);
    if (isBotMentioned(message)) {
      // Staff command first: "unmute him" + @Nexus Ai runs the moderation action
      // instead of handing the ticket back to the AI.
      const cmdHandled = await handleStaffMentionCommand(message).catch((err) => {
        console.error("Staff command failed:", err);
        return false;
      });
      if (cmdHandled) return;
      // A bare ping ("@Nexus Ai" / "take over") = hand the ticket back to the AI.
      const barePing = stripBotMentionText(message.content).trim();
      if (!barePing || /^(take ?over|take it|handle (it|this)|answer (it|them|him|her)|reply|continue|go ahead|you (take|handle) (it|this))[.!]?$/i.test(barePing)) {
        ticket.staffPaused = false;
        ticket.lastStaffAt = 0;
        ticket.takeoverPending = true;
        ticket.lastTakeoverAt = Date.now();
        ticket.lastTakeoverBy = message.author.id;
        saveTickets();
        console.log(`[ai] ${channel.name}: staff (${message.author.tag}) pinged the bot — handing over`);
        if (aiCfg.enabled) scheduleAiReply(channel, ticket, { takeover: true, triggerId: message.id });
        return;
      }
      // Staff / owner asked the bot something directly — answer THEM as the owner's
      // assistant (never a ticket greeting) and keep the ticket AI quiet.
      ticket.staffPaused = true;
      ticket.lastStaffAt = Date.now();
      ticket.takeoverPending = false;
      saveTickets();
      console.log(`[ai] ${channel.name}: staff (${message.author.tag}) pinged the bot — replying as staff request`);
      runGeneralAssistantReply(message, { staff: true }).catch((err) => console.error("Staff reply failed:", err));
      return;
    }
    // Staff typed "summarize what he wants" in a ticket without pinging the bot.
    const plainStaffText = stripBotMentionText(message.content);
    if (isSummarizeRequest(plainStaffText)) {
      const sentSummary = await postTicketSummary(channel, message.author.id);
      if (sentSummary) {
        ticket.staffPaused = true;
        ticket.lastStaffAt = Date.now();
        saveTickets();
        console.log(`[staff-cmd] ${channel.name}: ${message.author.tag} → summarize (ok)`);
        return;
      }
    }
    ticket.staffPaused = true;
    ticket.lastStaffAt = Date.now();
    saveTickets();
    console.log(`[ai] ${channel.name}: staff (${message.author.tag}) replied — AI paused`);
    return;
  }

  // Ticket owner says they're done / asks to close → close it for them.
  const isOwner = !ticket.userId || String(ticket.userId) === String(message.author.id);
  if (isOwner && wantsTicketClosed(message.content)) {
    clearAiTimer(channel.id);
    console.log(`[ticket] ${channel.name}: owner (${message.author.tag}) asked to close — closing`);
    await channel
      .send({
        content: `Alright — closing this ticket for you now. If you need anything else, just open a new ticket! 👋`
      })
      .catch(() => {});
    await closeTicket(channel.guild, channel, message.author, ticket);
    return;
  }

  if (!aiCfg.enabled) return;
  ticket.lastUserAt = Date.now();
  saveTickets();

  if (ticket.takeoverPending) {
    // Staff pinged the bot to take back over — answer the user's latest message fast.
    ticket.takeoverPending = false;
    saveTickets();
    scheduleAiReply(channel, ticket, { takeover: true, triggerId: message.id });
  } else if (ticket.staffPaused) {
    // Staff handled this ticket before. Give them time to answer the new message;
    // if they stay silent, the AI steps back in after staffTimeoutSeconds.
    scheduleAiReply(channel, ticket, { escalated: true, triggerId: message.id });
  } else {
    scheduleAiReply(channel, ticket, { triggerId: message.id });
  }
}

/* ------------------------------------------------------------------ */
/* Slash commands                                                      */
/* ------------------------------------------------------------------ */

function commandDefinitions() {
  return [
    new SlashCommandBuilder()
      .setName("ticket")
      .setDescription("Manage support tickets")
      .addSubcommand((s) =>
        s
          .setName("setup")
          .setDescription("Post the ticket panel in a channel")
          .addChannelOption((o) =>
            o.setName("channel").setDescription("Channel for the ticket panel").setRequired(true)
          )
      )
      .addSubcommand((s) => s.setName("close").setDescription("Close the current ticket"))
      .addSubcommand((s) =>
        s
          .setName("add")
          .setDescription("Add a user to the current ticket")
          .addUserOption((o) => o.setName("user").setDescription("User to add").setRequired(true))
      )
      .addSubcommand((s) =>
        s
          .setName("remove")
          .setDescription("Remove a user from the current ticket")
          .addUserOption((o) => o.setName("user").setDescription("User to remove").setRequired(true))
      )
      .toJSON(),
    new SlashCommandBuilder().setName("close").setDescription("Close the current ticket").toJSON(),
    new SlashCommandBuilder()
      .setName("faq")
      .setDescription("Show frequently asked questions")
      .toJSON(),
    new SlashCommandBuilder()
      .setName("new")
      .setDescription("Open a new support ticket right here")
      .toJSON(),
    new SlashCommandBuilder()
      .setName("ask")
      .setDescription("Ask the server assistant a question")
      .addStringOption((o) =>
        o.setName("question").setDescription("What do you want to ask?").setRequired(true).setMaxLength(500)
      )
      .toJSON(),
    new SlashCommandBuilder()
      .setName("summarize")
      .setDescription("Summarize this ticket for staff")
      .toJSON(),
    new SlashCommandBuilder()
      .setName("unmute")
      .setDescription("Remove a timeout from a member (staff only)")
      .addUserOption((o) => o.setName("user").setDescription("Member to unmute").setRequired(true))
      .addStringOption((o) => o.setName("reason").setDescription("Why are you unmuting them?").setRequired(false))
      .toJSON()
  ];
}

async function registerCommands() {
  if (!CLIENT_ID || !GUILD_ID) {
    console.warn("CLIENT_ID / GUILD_ID missing — slash commands not registered.");
    return;
  }
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commandDefinitions() });
  console.log(`Registered ${commandDefinitions().length} slash commands on guild ${GUILD_ID}.`);
}

function faqEmbed() {
  const embed = new EmbedBuilder()
    .setColor(0x7c3aed)
    .setTitle("❓ Frequently Asked Questions")
    .setFooter({ text: "Type your question in a ticket and the assistant answers automatically" });
  const list = knowledgeBase();
  for (const item of list.slice(0, 20)) embed.addFields({ name: item.question, value: item.answer.slice(0, 1024) });
  if (list.length === 0) embed.setDescription("No FAQ entries configured yet.");
  return embed;
}

async function handleCommand(interaction) {
  const name = interaction.commandName;

  if (name === "ping") {
    return interaction.reply({ content: "Pong 🏓", ephemeral: true });
  }

  if (name === "faq") {
    return interaction.reply({ embeds: [faqEmbed()], ephemeral: true });
  }

  if (name === "ask") {
    const question = interaction.options.getString("question") || "";
    await interaction.deferReply({ ephemeral: true });
    const messages = [
      { role: "system", content: buildChatSystemPrompt(interaction.guild) },
      { role: "user", content: `${interaction.user.username} asks: ${question}` }
    ];
    let answer = await callAiGateway(messages, { maxTokens: 500, temperature: 0.5 }).catch(() => null);
    if (!answer) {
      const hit = matchFaq(question);
      answer = hit ? hit.answer : "The AI is busy right now — open a ticket and staff will help you shortly.";
    }
    return interaction.editReply({ content: answer.slice(0, 1900) });
  }

  if (name === "unmute") {
    const staffOk = isStaff(interaction.member) || Boolean(interaction.memberPermissions?.has("ModerateMembers"));
    if (!staffOk) {
      return interaction.reply({ content: "Only staff can unmute members.", ephemeral: true });
    }
    const target = interaction.options.getUser("user");
    const reason = interaction.options.getString("reason") || "Unmuted by staff";
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) {
      return interaction.reply({ content: "That user isn't in this server.", ephemeral: true });
    }
    if (!member.isCommunicationDisabled()) {
      return interaction.reply({ content: `${target.tag} isn't muted right now.`, ephemeral: true });
    }
    try {
      await member.timeout(null, reason);
    } catch (err) {
      return interaction.reply({ content: `Could not unmute: ${err.message}`, ephemeral: true });
    }
    const unmutedMsg = await interaction.reply({ content: `🔊 Unmuted ${target.tag}${reason ? ` — ${reason}` : ""}.`, fetchReply: true });
    autoDeleteReply(unmutedMsg);
    await sendLog(interaction.guild, "🔊 Member Unmuted", 0x22c55e, [
      { name: "Member", value: `${target.tag} (${target.id})`, inline: true },
      { name: "By", value: `${interaction.user.tag}`, inline: true },
      { name: "Reason", value: reason.slice(0, 1000), inline: false }
    ]);
    return;
  }

  if (name === "summarize") {
    const ticket = getTicket(interaction.channelId);
    if (!ticket || ticket.closed) {
      return interaction.reply({ content: "Use this inside an active ticket channel.", ephemeral: true });
    }
    if (!isStaff(interaction.member)) {
      return interaction.reply({ content: "Only staff can summarize tickets.", ephemeral: true });
    }
    await interaction.deferReply();
    const summary = await summarizeChannel(interaction.channel, interaction.guild);
    const embed = new EmbedBuilder()
      .setColor(0x7c3aed)
      .setTitle(`📝 Ticket Summary · #${interaction.channel.name}`)
      .setDescription((summary || "No summary available.").slice(0, 4000))
      .setFooter({ text: "Nexus Support · AI summary" })
      .setTimestamp();
    return interaction.editReply({ embeds: [embed] });
  }

  if (name === "new") {
    return openTicketFor(interaction);
  }

  if (name === "close") {
    return closeFromInteraction(interaction);
  }

  if (name === "ticket") {
    const sub = interaction.options.getSubcommand();

    if (sub === "setup") {
      const channel = interaction.options.getChannel("channel");
      if (!channel || !channel.isTextBased()) {
        return interaction.reply({ content: "Pick a text channel for the panel.", ephemeral: true });
      }

      // Discord only waits 3 seconds for the first reply — acknowledge immediately
      // so posting the panel can never time out with "application did not respond".
      await interaction.deferReply({ ephemeral: true });

      try {
        await channel.send(buildTicketPanel());
        return await interaction.editReply({ content: `Ticket panel posted in ${channel}.` });
      } catch (err) {
        console.error("Panel setup failed:", err);
        const reason = err && err.message ? err.message : "unknown error";
        return await interaction.editReply({
          content: `Could not post the panel in ${channel}: ${reason}\nMake sure the bot has **Send Messages** and **Embed Links** permission in that channel.`
        });
      }
    }

    if (sub === "close") return closeFromInteraction(interaction);

    if (sub === "add" || sub === "remove") {
      const ticket = getTicket(interaction.channelId);
      if (!ticket || ticket.closed) {
        return interaction.reply({ content: "You can only use this inside an active ticket.", ephemeral: true });
      }
      if (!isStaff(interaction.member)) {
        return interaction.reply({ content: "Only staff can add or remove users.", ephemeral: true });
      }
      const user = interaction.options.getUser("user");
      if (sub === "add") {
        await interaction.deferReply();
        await interaction.channel.permissionOverwrites.edit(user.id, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: false
        });
        const addedMember =
          interaction.options.getMember("user") ||
          (await interaction.guild.members.fetch(user.id).catch(() => null)) ||
          user;
        await postTicketCreatedCard(interaction.channel, addedMember.user || addedMember, { pingStaff: false });
        const sentAdd = await interaction.editReply({ content: `Added ${user.toString()} to this ticket — they got the Ticket Created card.` });
        autoDeleteReply(sentAdd);
        return;
      }
      await interaction.deferReply();
      await interaction.channel.permissionOverwrites.edit(user.id, { ViewChannel: false });
      await sendUserNotice(interaction.guild, user, {
        title: "➖ You Were Removed From a Ticket",
        description: `You no longer have access to **#${interaction.channel.name}** in **${interaction.guild.name}** (removed by ${interaction.user.tag}). You're still welcome in the server — you can open a new ticket anytime.`,
        color: 0x7c3aed,
        withInvite: false
      }).catch(() => {});
      const sentRemove = await interaction.editReply({ content: `Removed ${user.toString()} from this ticket — they got a notice with an invite back.` });
      autoDeleteReply(sentRemove);
      return;
    }
  }

  return interaction.reply({ content: "Unknown command.", ephemeral: true });
}

async function openTicketFor(interaction) {
  const guild = interaction.guild;
  if (!guild) return interaction.reply({ content: "Tickets only work inside a server.", ephemeral: true });

  const existing = findOpenTicketFor(interaction.user.id);
  if (existing) {
    return interaction.reply({
      content: `You already have an open ticket: <#${existing.channelId}>`,
      ephemeral: true
    });
  }

  const openCount = [...tickets.values()].filter((t) => t.userId === interaction.user.id && !t.closed).length;
  if (openCount >= (config.maxTicketsPerUser || 2)) {
    return interaction.reply({ content: "You have reached the maximum number of open tickets.", ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });
  try {
    const channel = await createTicketChannel(guild, interaction.user);
    await interaction.editReply({ content: `Ticket opened: ${channel.toString()}` });
  } catch (err) {
    console.error("Open ticket failed:", err);
    await interaction.editReply({ content: `Could not create a ticket: ${err.message}` });
  }
}

async function closeFromInteraction(interaction) {
  const ticket = getTicket(interaction.channelId);
  if (!ticket || ticket.closed) {
    return interaction.reply({ content: "This is not an active ticket channel.", ephemeral: true });
  }
  const staff = isStaff(interaction.member);
  const owner = ticket.userId ? interaction.user.id === ticket.userId : false;
  if (!staff && !owner) {
    return interaction.reply({ content: "You do not have permission to close this ticket.", ephemeral: true });
  }
  await interaction.reply({ content: "Closing ticket — saving transcript…", ephemeral: true });
  await closeTicket(interaction.guild, interaction.channel, interaction.user, ticket);
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

async function ensureAvatar() {
  const avatarPath = path.join(__dirname, "avatar.png");
  if (!fs.existsSync(avatarPath)) return;
  try {
    const current = client.user.displayAvatarURL({ extension: "png", size: 512 });
    const buf = fs.readFileSync(avatarPath);
    // Only upload when the bot isn't already using the Nexus mark.
    const res = await fetch(current).catch(() => null);
    const existing = res && res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    if (existing && existing.equals(buf)) return;
    await client.user.setAvatar(buf);
    console.log("[avatar] Nexus AI profile picture set");
  } catch (err) {
    console.error("[avatar] could not set avatar:", err.message);
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag} (${c.user.id})`);
  try {
    await ensureAvatar();
  } catch (err) {
    console.error("Avatar failed:", err.message);
  }
  try {
    await registerCommands();
  } catch (err) {
    console.error("Command registration failed:", err.message);
  }
  // Reset stale open tickets whose channels were deleted while offline.
  for (const [channelId, t] of [...tickets.entries()]) {
    if (t.closed) {
      tickets.delete(channelId);
      continue;
    }
    const ch = await c.channels.fetch(channelId).catch(() => null);
    if (!ch) {
      tickets.delete(channelId);
    }
  }
  saveTickets();
  // Catch up on messages that arrived while the bot was offline / restarting.
  setTimeout(() => {
    catchUpMissedTickets().catch((err) => console.error("Catch-up failed:", err.message));
  }, 3000);
});

async function catchUpMissedTickets() {
  for (const [channelId, ticket] of [...tickets.entries()]) {
    if (ticket.closed) continue;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) continue;
    const fetched = await channel.messages.fetch({ limit: 20 }).catch(() => null);
    if (!fetched) continue;
    const msgs = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    let lastBot = 0;
    let lastUser = null;
    let lastStaff = 0;
    for (const m of msgs) {
      if (m.author.id === client.user.id) lastBot = m.createdTimestamp;
      else if (m.author.bot) continue;
      else {
        const mem = m.member || (await channel.guild.members.fetch(m.author.id).catch(() => null));
        if (isStaff(mem)) {
          lastStaff = m.createdTimestamp;
        } else if (!isDirectBotMention(m)) {
          lastUser = m;
        }
      }
    }
    if (!lastUser) continue;
    if (lastBot && lastBot >= lastUser.createdTimestamp) continue;
    if (ticket.lastAnsweredAt && ticket.lastAnsweredAt >= lastUser.createdTimestamp) continue;
    if (ticket.staffPaused && lastStaff >= lastUser.createdTimestamp) continue;
    console.log(`[ai] ${channel.name}: catching up on missed message from ${lastUser.author.tag}`);
    if (ticket.takeoverPending) {
      scheduleAiReply(channel, ticket, { takeover: true });
    } else if (ticket.staffPaused) {
      scheduleAiReply(channel, ticket, { escalated: true });
    } else {
      scheduleAiReply(channel, ticket, {});
    }
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      const sub = interaction.options.getSubcommand(false);
      console.log(`[cmd] /${interaction.commandName}${sub ? " " + sub : ""} by ${interaction.user.tag}`);
      await handleCommand(interaction);
      return;
    }

    if (interaction.isButton()) {
      if (interaction.customId === "open_ticket") {
        await openTicketFor(interaction);
        return;
      }
      if (interaction.customId === "close_ticket") {
        const ticket = getTicket(interaction.channelId);
        if (!ticket || ticket.closed) {
          await interaction.reply({ content: "This is not an active ticket channel.", ephemeral: true });
          return;
        }
        const staff = isStaff(interaction.member);
        const owner = ticket.userId ? interaction.user.id === ticket.userId : false;
        if (!staff && !owner) {
          await interaction.reply({ content: "You do not have permission to close this ticket.", ephemeral: true });
          return;
        }
        await interaction.reply({ content: "Closing ticket — saving transcript…", ephemeral: true });
        await closeTicket(interaction.guild, interaction.channel, interaction.user, ticket);
      }
    }
  } catch (err) {
    console.error("Interaction error:", err);
    try {
      const payload = { content: "Something went wrong handling that.", ephemeral: true };
      if (interaction.replied || interaction.deferred) await interaction.followUp(payload);
      else await interaction.reply(payload);
    } catch {
      // interaction already gone
    }
  }
});

client.on(Events.MessageCreate, (message) => {
  if (isDuplicateMessage(message?.id)) {
    console.log(`[dedupe] skipped duplicate message ${message.id}`);
    return;
  }
  handleBadWords(message)
    .then((flagged) => {
      if (flagged) return;
      handleTicketMessage(message).catch((err) => console.error("Ticket message handler:", err));
      handleGeneralMessage(message).catch((err) => console.error("General assistant handler:", err));
    })
    .catch((err) => console.error("Bad word filter:", err));
});

client.on(Events.MessageReactionAdd, (reaction, user) => {
  handleCleanupReaction(reaction, user).catch((err) => console.error("Cleanup reaction handler:", err));
});

// Someone left the server — DM them an invite so they can rejoin if they want.
client.on(Events.GuildMemberRemove, (member) => {
  const user = member?.user;
  if (!user || user.bot) return;
  const guild = member.guild;
  if (!guild) return;
  (async () => {
    const sent = await sendUserNotice(guild, user, {
      title: "👋 You left the server",
      description: `You left **${guild.name}**. If you want to come back, use the invite below — no questions asked.`,
      color: 0x7c3aed,
      withInvite: true
    });
    if (sent) console.log(`[leave] sent rejoin invite DM to ${user.tag || user.id}`);
  })().catch((err) => console.error("[leave] rejoin DM failed:", err.message));
});

client.on(Events.Error, (err) => console.error("Client error:", err));
client.on(Events.Warn, (info) => console.warn("Client warning:", info));

process.on("unhandledRejection", (err) => console.error("Unhandled rejection:", err));

// Cloud hosts (Render, Railway, etc.) inject PORT and require an HTTP listener.
// Local runs don't set PORT, so no server is started there.
if (process.env.PORT) {
  const http = require("http");
  const port = Number(process.env.PORT) || 3000;
  const status = () => ({ ok: true, bot: client.user ? client.user.tag : null, uptime: Math.round(process.uptime()) });
  const server = http.createServer((req, res) => {
    if (req.url === "/health" || req.url === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(status()));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  server.listen(port, "0.0.0.0", () => console.log(`Health server listening on 0.0.0.0:${port}`));
  server.on("error", (err) => console.error("Health server error:", err.message));
}

client.login(TOKEN).catch((err) => {
  console.error("Login failed:", err.message);
  console.error("Check that DISCORD_TOKEN in .env is the current bot token from the Developer Portal.");
  process.exit(1);
});
