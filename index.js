const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const TOKEN = process.env.TOKEN;

// ====== إعدادات القنوات والصور والرانك (بوت 2) ======
const RULES_CHANNEL_ID = '1586437329520951447';
const RANK_CHANNEL_ID = '1586450101994524903';
const COMMANDS_CHANNEL_ID = '1586450173448556714';

// ربط كل مستوى بآيدي الرتبة الخاصة فيه
const LEVEL_ROLES = {
  1: '1586450267090591816',
  5: '1586450296307982336',
  10: '1586450301034954833',
  15: '1586450304734601398',
  20: '1586450308228448377',
  25: '1586450311499878420',
  30: '1586450389518262413',
  35: '1586450394626924585',
  40: '1586450398665900329',
};

const XP_PER_MESSAGE = 15;
const VOICE_XP_PER_MINUTE = 10;
const COOLDOWN_MS = 30 * 1000; // 30 ثانية بين كل كسب نقاط كتابية
const DATA_FILE = path.join(__dirname, 'levels-2.json');
const cooldowns = new Map();
const voiceSessions = new Map(); // key: `${guildId}:${userId}` -> { guildId, userId, joinedAt, channelId }

function loadLevels() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.writeFileSync(DATA_FILE, JSON.stringify({}, null, 2));
    }
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveLevels(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function ensureUserRecord(levelsData, guildId, userId) {
  levelsData[guildId] ??= {};
  levelsData[guildId][userId] ??= {
    xp: 0,
    textXp: 0,
    voiceXp: 0,
    level: 1,
  };
  const record = levelsData[guildId][userId];
  record.textXp ??= record.xp || 0;
  record.voiceXp ??= 0;
  record.xp = record.textXp + record.voiceXp;
  record.level ??= getLevelFromXp(record.xp);
  return record;
}

// تدرج صعب من 1 إلى 40 (حرق حقيقي للرتب)
function getXpForLevel(level) {
  if (level <= 1) return 0;
  const n = level - 1;
  return Math.round(350 * n + 85 * n * n + 6 * Math.pow(n, 3));
}

function getLevelFromXp(xp) {
  let level = 1;
  while (level < 40 && getXpForLevel(level + 1) <= xp) {
    level++;
  }
  return level;
}

async function assignMilestoneRoles(member, newLevel) {
  const milestonesToCheck = [1];
  for (let lvl = 5; lvl <= newLevel; lvl += 5) {
    milestonesToCheck.push(lvl);
  }

  for (const lvl of milestonesToCheck) {
    if (lvl > newLevel) continue;
    const roleId = LEVEL_ROLES[lvl];
    if (!roleId) continue;

    const role = member.guild.roles.cache.get(roleId);
    if (!role) continue;

    if (!member.roles.cache.has(role.id)) {
      try {
        await member.roles.add(role);
      } catch (err) {
        console.error(`فشل إعطاء رتبة المستوى ${lvl}:`, err);
      }
    }
  }
}

async function handleLevelUpNotifications(guild, user, member, oldLevel, newLevel) {
  if (newLevel <= oldLevel) return;

  if (member) {
    await assignMilestoneRoles(member, newLevel);
  }

  const targetChannel = RANK_CHANNEL_ID
    ? guild.channels.cache.get(RANK_CHANNEL_ID)
    : null;

  if (targetChannel && targetChannel.isTextBased()) {
    const milestoneNote = newLevel === 1 || newLevel % 5 === 0 ? ' وحصلت على رتبة جديدة!' : '';
    await targetChannel.send(
      `🎉 ${user}، زدت لفل ووصلت إلى **المستوى ${newLevel}**${milestoneNote}`
    );
  }
}

function flushVoiceSessionXp(key, now = Date.now()) {
  const session = voiceSessions.get(key);
  if (!session) return;

  const elapsedMinutes = Math.floor((now - session.joinedAt) / 60000);
  if (elapsedMinutes <= 0) return;

  session.joinedAt += elapsedMinutes * 60000;
  const gainedVoiceXp = elapsedMinutes * VOICE_XP_PER_MINUTE;

  const levelsData = loadLevels();
  const record = ensureUserRecord(levelsData, session.guildId, session.userId);
  const oldLevel = record.level;

  record.voiceXp += gainedVoiceXp;
  record.xp = record.textXp + record.voiceXp;
  const newLevel = getLevelFromXp(record.xp);
  record.level = newLevel;

  saveLevels(levelsData);

  if (newLevel > oldLevel) {
    const guild = client.guilds.cache.get(session.guildId);
    if (guild) {
      const member = guild.members.cache.get(session.userId);
      const user = member?.user;
      if (user) {
        handleLevelUpNotifications(guild, user, member, oldLevel, newLevel).catch((err) =>
          console.error('خطأ في إشعار لفل الصوت:', err)
        );
      }
    }
  }
}

function buildTopEmbed(guild, guildLevels) {
  const entries = Object.entries(guildLevels || {}).map(([userId, info]) => {
    const textXp = info.textXp ?? info.xp ?? 0;
    const voiceXp = info.voiceXp ?? 0;
    return {
      userId,
      textXp,
      voiceXp,
      totalXp: info.xp ?? textXp + voiceXp,
    };
  });

  const topText = [...entries]
    .sort((a, b) => b.textXp - a.textXp)
    .slice(0, 5);

  const topVoice = [...entries]
    .sort((a, b) => b.voiceXp - a.voiceXp)
    .slice(0, 5);

  const textLines =
    topText.length > 0
      ? topText
          .map((item, idx) => `**#${idx + 1} |** <@${item.userId}> — **${item.textXp} XP**`)
          .join('\n')
      : 'لا يوجد تفاعل كتابي بعد.';

  const voiceLines =
    topVoice.length > 0
      ? topVoice
          .map((item, idx) => `**#${idx + 1} |** <@${item.userId}> — **${item.voiceXp} XP**`)
          .join('\n')
      : 'لا يوجد تفاعل صوتي بعد.';

  return new EmbedBuilder()
    .setColor('#ffffff')
    .setTitle('📋 لائحة متصدرين نقاط السيرفر')
    .addFields(
      {
        name: '💬 أعلى 5 كتابياً',
        value: textLines,
        inline: true,
      },
      {
        name: '🎙️ أعلى 5 صوتياً',
        value: voiceLines,
        inline: true,
      }
    )
    .setFooter({ text: guild.name })
    .setTimestamp();
}

function isAllowedInCommandsChannel(message) {
  if (!COMMANDS_CHANNEL_ID) {
    return true;
  }
  return message.channel.id === COMMANDS_CHANNEL_ID;
}

const THUMBNAIL_URL = '';
const BANNER_URL = 'https://media.discordapp.net/attachments/1586437329520951447/1586473978644668509/34789799-3091-4d38-8589-dc8fcae726ee.gif?ex=6b316e87&is=6b301d07&hm=e61f7ef10cfbdbcc564b07d75af8623de24e63805cc132368f3ce7ca0428b26e';

const RULES_FIELDS = [
  {
    name: '1 • الاحترام والتعامل',
    value: 'الكلام باحترام أساس وجودك هنا.\nأي إساءة أو تقليل أو استفزاز لأي شخص غير مقبول.',
  },
  {
    name: '2 • الخصوصية خط أحمر',
    value: 'ممنوع نشر صور أو معلومات أو محادثات خاصة لأي عضو.\nالخصوصية للجميع بدون استثناء.',
  },
  {
    name: '3 • المواضيع الحساسة',
    value: 'الدين والمعتقدات والآراء الشخصية ليست محل سخرية أو نقاش هجومي.\nأي تجاوز يُحسب مخالفة.',
  },
  {
    name: '4 • الإزعاج والتكرار',
    value: 'تكرار الرسائل أو الإزعاج أو التخريب ممنوع.\nالنظام موجود لراحة الأعضاء.',
  },
  {
    name: '5 • الرسائل الخاصة',
    value: 'ممنوع الإزعاج في الخاص أو الضغط على الأعضاء.\nأي تصرّف غير لائق يُحاسب عليه.',
  },
  {
    name: '6 • العقوبات',
    value: 'الالتزام بالقوانين مسؤولية الجميع.\nأي مخالفة متعمدة قد تؤدي إلى إسكات مؤقت أو إجراء مباشر.',
  },
  {
    name: '7 • الحظر النهائي',
    value: 'المخالفات الكبيرة أو المتكررة قد تؤدي إلى حظر دائم بدون إنذار.',
  },
];

const RULES_CLOSING = 'وجودك معنا يعني التزامك بهذه القوانين.\nاستمتع، تفاعل، وخلي الجو لطيف للجميع.';

function buildRulesEmbed() {
  const embed = new EmbedBuilder()
    .setColor('#ffffff')
    .setTitle('قوانين السيرفر - اقرأها قبل التفاعل')
    .addFields(...RULES_FIELDS, {
      name: '\u200b',
      value: RULES_CLOSING,
    });

  if (THUMBNAIL_URL) embed.setThumbnail(THUMBNAIL_URL);
  if (BANNER_URL) embed.setImage(BANNER_URL);

  return embed;
}

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}!`);

  setInterval(() => {
    const now = Date.now();
    for (const key of voiceSessions.keys()) {
      flushVoiceSessionXp(key, now);
    }
  }, 60 * 1000);

  if (RULES_CHANNEL_ID) {
    try {
      const channel = await client.channels.fetch(RULES_CHANNEL_ID);
      if (channel && channel.isTextBased()) {
        const messages = await channel.messages.fetch({ limit: 5 });
        if (messages.size === 0) {
          await channel.send({ embeds: [buildRulesEmbed()] });
        }
      }
    } catch (err) {
      console.error('خطأ في إرسال القوانين تلقائياً:', err);
    }
  }
});

client.on('voiceStateUpdate', (oldState, newState) => {
  const member = newState.member || oldState.member;
  if (!member || member.user.bot) return;

  const guildId = member.guild.id;
  const userId = member.id;
  const key = `${guildId}:${userId}`;
  const now = Date.now();

  const wasEligible = Boolean(oldState.channelId) && !oldState.selfMute && !oldState.selfDeaf;
  const isEligible = Boolean(newState.channelId) && !newState.selfMute && !newState.selfDeaf;

  if (wasEligible && !isEligible) {
    flushVoiceSessionXp(key, now);
    voiceSessions.delete(key);
  } else if (!wasEligible && isEligible) {
    voiceSessions.set(key, {
      guildId,
      userId,
      channelId: newState.channelId,
      joinedAt: now,
    });
  } else if (wasEligible && isEligible && oldState.channelId !== newState.channelId) {
    flushVoiceSessionXp(key, now);
    voiceSessions.set(key, {
      guildId,
      userId,
      channelId: newState.channelId,
      joinedAt: now,
    });
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  const content = message.content.trim().toLowerCase();

  if (content === '!ping') {
    await message.reply('شغال 100% يا وحش! ⚡');
    return;
  }

  if (content === '!hi') {
    await message.reply(`أهلاً ${message.author.username} 👋`);
    return;
  }

  if (content === '!rules') {
    await message.channel.send({ embeds: [buildRulesEmbed()] });
    return;
  }

  const levelsData = loadLevels();
  const guildId = message.guild.id;
  const userId = message.author.id;
  const userInfo = ensureUserRecord(levelsData, guildId, userId);

  if (content === '!rank') {
    if (!isAllowedInCommandsChannel(message)) return;
    const nextLevelXp =
      userInfo.level >= 40 ? userInfo.xp : getXpForLevel(userInfo.level + 1);
    await message.reply(
      `المستوى: **${userInfo.level}** | الإجمالي: **${userInfo.xp} / ${nextLevelXp} XP** (كتابة: ${userInfo.textXp} | صوت: ${userInfo.voiceXp})`
    );
    return;
  }

  if (content === '!top') {
    if (!isAllowedInCommandsChannel(message)) return;
    await message.channel.send({ embeds: [buildTopEmbed(message.guild, levelsData[guildId])] });
    return;
  }

  const cooldownKey = `${guildId}:${userId}`;
  const now = Date.now();
  const lastGain = cooldowns.get(cooldownKey) || 0;

  if (now - lastGain >= COOLDOWN_MS) {
    cooldowns.set(cooldownKey, now);

    const oldLevel = userInfo.level;
    userInfo.textXp += XP_PER_MESSAGE;
    userInfo.xp = userInfo.textXp + userInfo.voiceXp;
    const newLevel = getLevelFromXp(userInfo.xp);
    userInfo.level = newLevel;

    saveLevels(levelsData);

    if (newLevel > oldLevel) {
      await handleLevelUpNotifications(message.guild, message.author, message.member, oldLevel, newLevel);
    }
  }
});

client.login(TOKEN);
