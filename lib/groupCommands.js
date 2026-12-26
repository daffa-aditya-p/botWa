import { config } from '../config.js';
import { safeReply, groupCache } from './antiBan.js';
import { addDashboardLog } from './dashboard.js';
import { isOwner } from './channel.js';
import {
  getGroupSettings,
  updateGroupSetting,
  isGroupBotEnabled,
  setGroupBotEnabled,
  listDisabledGroups,
  bareJidId,
  resolveTargetUsers,
  addUserWarn,
  clearUserWarn,
  setMutedUser,
  updateGroupPictureWithFfmpeg
} from './groupManager.js';

const AUTO_MOD_TOGGLES = {
  antilink: { key: 'antilink', label: 'Anti-Link Promosi & Grup WA' },
  antitoxic: { key: 'antitoxic', label: 'Anti-Toxic / Kata Kasar' },
  antivirtex: { key: 'antivirtex', label: 'Anti-Virtex / Anti-Crash' },
  antitagall: { key: 'antitagall', label: 'Anti-Tagall Member Biasa' },
  antidelete: { key: 'antidelete', label: 'Anti-Delete (Bongkar Pesan Dihapus)' },
  welcome: { key: 'welcome', label: 'Sambutan Member Baru (Welcome)' },
  goodbye: { key: 'goodbye', label: 'Salam Perpisahan Member (Goodbye)' }
};

async function requireGroupAdmin(sock, senderJid, roles, m) {
  if (!roles?.isUserAdmin) {
    await safeReply(sock, senderJid, { text: '🔒 Perintah ini hanya untuk *Admin Grup* atau Owner Bot!' }, m);
    return false;
  }
  return true;
}

async function requireBotAdmin(sock, senderJid, roles, m) {
  if (!roles?.isBotAdmin) {
    await safeReply(sock, senderJid, { text: '⚠️ Jadikan bot sebagai *Admin Grup* terlebih dahulu untuk memakai fitur ini!' }, m);
    return false;
  }
  return true;
}

function getBotAndOwnerIds(sock) {
  const ids = new Set();
  for (const raw of [sock?.user?.id, sock?.user?.lid, ...(config.ownerNumber || [])]) {
    const d = bareJidId(raw).replace(/[^0-9]/g, '');
    if (!d) continue;
    ids.add(d);
    if (d.startsWith('08')) ids.add(`628${d.slice(2)}`);
  }
  return ids;
}

function filterProtectedTargets(targets = [], sock) {
  const protectedIds = getBotAndOwnerIds(sock);
  return targets.filter((jid) => {
    const d = bareJidId(jid).replace(/[^0-9]/g, '');
    const norm = d.startsWith('08') ? `628${d.slice(2)}` : d;
    return !protectedIds.has(d) && !protectedIds.has(norm);
  });
}

function isBotSelfParticipant(participantJid, sock) {
  if (!participantJid) return false;
  const p = bareJidId(participantJid);
  return [sock?.user?.id, sock?.user?.lid].filter(Boolean).map(bareJidId).includes(p);
}

/**
 * Menangani seluruh perintah Super-Admin & Auto-Moderation Grup.
 * Mengembalikan true jika command ditangani, false jika bukan perintah grup.
 */
export async function handleGroupCommand({
  sock,
  senderJid,
  isGroup,
  m,
  msgContent,
  quoted,
  rawQuoted,
  command,
  args,
  roles,
  groupMetadata,
  downloadMedia,
  pushName
}) {
  // .rvo (Read View-Once) bekerja baik di DM maupun di Grup
  if (command === 'rvo' || command === 'readviewonce') {
    const hasViewOnceWrapper = Boolean(
      rawQuoted?.viewOnceMessage ||
      rawQuoted?.viewOnceMessageV2 ||
      rawQuoted?.viewOnceMessageV2Extension
    );
    const voImg = quoted?.imageMessage;
    const voVid = quoted?.videoMessage;
    const voAud = quoted?.audioMessage;
    const isViewOnce = hasViewOnceWrapper || Boolean(voImg?.viewOnce || voVid?.viewOnce || voAud?.viewOnce);

    if (!isViewOnce || (!voImg && !voVid && !voAud)) {
      await safeReply(
        sock,
        senderJid,
        { text: `👁️ Balas/reply foto, video, atau VN *Sekali Lihat (View Once)* dengan mengetik *${config.prefix}rvo*` },
        m
      );
      return true;
    }

    try {
      await sock.sendPresenceUpdate('composing', senderJid);
      if (voImg) {
        const buf = await downloadMedia(voImg, 'image');
        await safeReply(sock, senderJid, { image: buf, caption: voImg.caption ? `👁️ *View Once:* ${voImg.caption}` : '👁️ *View Once Dibuka*' }, m);
      } else if (voVid) {
        const buf = await downloadMedia(voVid, 'video');
        await safeReply(sock, senderJid, { video: buf, caption: voVid.caption ? `👁️ *View Once:* ${voVid.caption}` : '👁️ *View Once Dibuka*' }, m);
      } else if (voAud) {
        const buf = await downloadMedia(voAud, 'audio');
        await safeReply(sock, senderJid, { audio: buf, mimetype: voAud.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(voAud.ptt) }, m);
      }
      addDashboardLog('CMD', `RVO View-Once dibuka oleh ${pushName}`);
    } catch (err) {
      await safeReply(sock, senderJid, { text: `✖ Gagal membuka View-Once: ${err.message}` }, m);
    }
    return true;
  }

  // Kontrol .botoff/.boton/.listbotoff/.listgrup wajib via DM agar tidak mengganggu bot lain di grup
  if (
    command === 'botoff' ||
    command === 'disablebot' ||
    command === 'mutebot' ||
    command === 'boton' ||
    command === 'enablebot' ||
    command === 'unmutebot' ||
    command === 'listbotoff' ||
    command === 'listgrup'
  ) {
    // Diam total di dalam grup (tidak membalas siapa pun)
    if (isGroup) return true;

    const isOwnerCaller = roles?.isOwnerUser ?? isOwner(senderJid, m, sock);
    if (!isOwnerCaller) {
      await safeReply(sock, senderJid, { text: '🔒 Perintah ini khusus *Owner Bot* (hanya via DM)!' }, m);
      return true;
    }

    if (command === 'listbotoff') {
      const disabled = listDisabledGroups();
      if (!disabled.length) {
        await safeReply(sock, senderJid, { text: '✅ Tidak ada grup yang sedang di-nonaktifkan (bot aktif di semua grup).' }, m);
        return true;
      }
      const lines = disabled.map((jid, i) => `${i + 1}. \`${jid}\``).join('\n');
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `🔕 *DAFTAR GRUP NONAKTIF (${disabled.length})*\n\n${lines}\n\n` +
            `_Ketik *${config.prefix}boton <id_grup>* dari DM untuk mengaktifkan kembali._`
        },
        m
      );
      return true;
    }

    if (command === 'listgrup') {
      try {
        const all = await sock.groupFetchAllParticipating();
        const entries = Object.values(all || {});
        if (!entries.length) {
          await safeReply(sock, senderJid, { text: '📭 Bot belum tergabung di grup mana pun.' }, m);
          return true;
        }
        const lines = entries.map((g, i) => {
          const jid = g.id;
          const on = isGroupBotEnabled(jid);
          return `${i + 1}. *${g.subject || 'Tanpa Nama'}*\n   Status: ${on ? '✅ ON' : '🔕 OFF'} | ID: \`${jid}\``;
        });
        await safeReply(
          sock,
          senderJid,
          {
            text:
              `👥 *DAFTAR GRUP BOT (${entries.length})*\n\n${lines.join('\n\n')}\n\n` +
              `_Gunakan *${config.prefix}botoff <id_grup>* atau *${config.prefix}boton <id_grup>* dari DM._`
          },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengambil daftar grup: ${err.message}` }, m);
      }
      return true;
    }

    const enable = command === 'boton' || command === 'enablebot' || command === 'unmutebot';
    const argTarget = (args[0] || '').trim();
    if (!argTarget) {
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `Gunakan dari DM dengan JID grup:\n` +
            `• *${config.prefix}${enable ? 'boton' : 'botoff'} <id_grup@g.us>*\n\n` +
            `_Ketik *${config.prefix}listgrup* untuk melihat daftar ID semua grup._`
        },
        m
      );
      return true;
    }

    const cleanedTarget = argTarget.replace(/[^0-9@g.us-]/gi, '');
    const targetGroupJid = cleanedTarget.endsWith('@g.us') ? cleanedTarget : `${cleanedTarget}@g.us`;
    if (!/^\d[\d-]+@g\.us$/.test(targetGroupJid)) {
      await safeReply(sock, senderJid, { text: `⚠️ Format ID grup tidak valid.\nContoh: *${config.prefix}${enable ? 'boton' : 'botoff'} 120363413925157902@g.us*` }, m);
      return true;
    }

    setGroupBotEnabled(targetGroupJid, enable);
    addDashboardLog('SYSTEM', `Bot ${enable ? 'DI-AKTIFKAN' : 'DI-NONAKTIFKAN'} di grup ${targetGroupJid.split('@')[0]}`);

    const statusLine = enable
      ? `✅ Bot sekarang *AKTIF* kembali di grup:\n\`${targetGroupJid}\``
      : `🔕 Bot sekarang *NONAKTIF (Silent Mode)* di grup:\n\`${targetGroupJid}\`\n\n_Semua command, auto-mod, anti-delete, welcome/goodbye, dan reply mention dibungkam agar tidak tabrakan dengan bot lain._\n_Untuk menyalakan lagi dari DM: *${config.prefix}boton ${targetGroupJid}*_`;

    await safeReply(sock, senderJid, { text: statusLine }, m);
    return true;
  }

  // Tangani toggle auto-moderasi secara seragam
  if (command in AUTO_MOD_TOGGLES) {
    if (!isGroup) {
      await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
      return true;
    }
    if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;

    const cfg = AUTO_MOD_TOGGLES[command];
    const mode = args[0]?.toLowerCase();
    const settings = getGroupSettings(senderJid);

    if (mode !== 'on' && mode !== 'off') {
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `🛡️ *${cfg.label}*\n` +
            `Status saat ini: *${settings[cfg.key] ? 'AKTIF ✅' : 'NONAKTIF ❌'}*\n\n` +
            `Gunakan:\n• *${config.prefix}${command} on*\n• *${config.prefix}${command} off*`
        },
        m
      );
      return true;
    }

    const enabled = mode === 'on';
    updateGroupSetting(senderJid, cfg.key, enabled);
    addDashboardLog('CMD', `${cfg.label} -> ${enabled ? 'ON' : 'OFF'} di ${groupMetadata?.subject || senderJid}`);
    await safeReply(
      sock,
      senderJid,
      { text: `${enabled ? '✅' : '❌'} *${cfg.label}* berhasil di-*${enabled ? 'AKTIFKAN' : 'NONAKTIFKAN'}* untuk grup ini.` },
      m
    );
    return true;
  }

  switch (command) {
    case 'tagall': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya bisa digunakan di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      const participants = groupMetadata?.participants || [];
      const userMsg = args.join(' ') || 'Pengumuman untuk semua member!';
      let tagText = `📢 *TAG ALL MEMBER (${participants.length})*\n💬 *Pesan:* ${userMsg}\n\n`;
      const mentions = [];
      for (const p of participants) {
        tagText += `• @${bareJidId(p.id)}\n`;
        mentions.push(p.id);
      }
      await safeReply(sock, senderJid, { text: tagText, mentions }, m);
      return true;
    }

    case 'hidetag': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya bisa digunakan di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      const participants = groupMetadata?.participants || [];
      const userMsg = args.join(' ') || 'Pemberitahuan penting!';
      const mentions = participants.map((p) => p.id);
      await safeReply(sock, senderJid, { text: userMsg, mentions }, m);
      return true;
    }

    case 'tagadmin': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya bisa digunakan di dalam grup!' }, m);
        return true;
      }
      const admins = (groupMetadata?.participants || []).filter((p) => p.admin === 'admin' || p.admin === 'superadmin');
      if (!admins.length) {
        await safeReply(sock, senderJid, { text: 'Tidak ada admin ditemukan.' }, m);
        return true;
      }
      const userMsg = args.join(' ') || 'Halo Admin, mohon perhatiannya!';
      const mentions = admins.map((a) => a.id);
      let txt = `👮 *PANGGIL ADMIN GRUP*\n💬 *Pesan:* ${userMsg}\n\n`;
      for (const a of admins) txt += `• @${bareJidId(a.id)}\n`;
      await safeReply(sock, senderJid, { text: txt, mentions }, m);
      return true;
    }

    case 'kick':
    case 'keluarkan': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const rawTargets = resolveTargetUsers(m, msgContent, args);
      const targets = filterProtectedTargets(rawTargets, sock);
      if (!targets.length) {
        await safeReply(
          sock,
          senderJid,
          { text: rawTargets.length ? '🛡️ Tidak dapat mengeluarkan *Bot* atau *Owner Bot*!' : `Tag atau reply pesan anggota yang ingin dikeluarkan.\nContoh: *${config.prefix}kick @user*` },
          m
        );
        return true;
      }
      try {
        await sock.groupParticipantsUpdate(senderJid, targets, 'remove');
        groupCache.del(senderJid);
        await safeReply(
          sock,
          senderJid,
          { text: `👢 Berhasil mengeluarkan ${targets.map((t) => `@${bareJidId(t)}`).join(', ')} dari grup.`, mentions: targets },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengeluarkan anggota: ${err.message}` }, m);
      }
      return true;
    }

    case 'add':
    case 'tambah': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const targets = resolveTargetUsers(m, msgContent, args);
      if (!targets.length) {
        await safeReply(sock, senderJid, { text: `Masukkan nomor HP yang ingin ditambahkan.\nContoh: *${config.prefix}add 081234567890*` }, m);
        return true;
      }
      try {
        const res = await sock.groupParticipantsUpdate(senderJid, targets, 'add');
        groupCache.del(senderJid);
        const statuses = (res || []).map((r) => `• @${bareJidId(r.jid)} (Status: ${r.status})`).join('\n');
        await safeReply(
          sock,
          senderJid,
          { text: `➕ *Hasil Tambah Anggota:*\n${statuses || 'Diproses!'}`, mentions: targets },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal menambah anggota: ${err.message}` }, m);
      }
      return true;
    }

    case 'promote':
    case 'adminkan': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const targets = resolveTargetUsers(m, msgContent, args);
      if (!targets.length) {
        await safeReply(sock, senderJid, { text: `Tag atau reply anggota yang ingin diangkat menjadi Admin.\nContoh: *${config.prefix}promote @user*` }, m);
        return true;
      }
      try {
        await sock.groupParticipantsUpdate(senderJid, targets, 'promote');
        groupCache.del(senderJid);
        await safeReply(
          sock,
          senderJid,
          { text: `👑 ${targets.map((t) => `@${bareJidId(t)}`).join(', ')} kini menjadi *Admin Grup*!`, mentions: targets },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal promote anggota: ${err.message}` }, m);
      }
      return true;
    }

    case 'demote':
    case 'unadmin': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const rawTargets = resolveTargetUsers(m, msgContent, args);
      const targets = filterProtectedTargets(rawTargets, sock);
      if (!targets.length) {
        await safeReply(
          sock,
          senderJid,
          { text: rawTargets.length ? '🛡️ Tidak dapat men-demote *Bot* atau *Owner Bot*!' : `Tag atau reply Admin yang ingin diturunkan jabatannya.\nContoh: *${config.prefix}demote @user*` },
          m
        );
        return true;
      }
      try {
        await sock.groupParticipantsUpdate(senderJid, targets, 'demote');
        groupCache.del(senderJid);
        await safeReply(
          sock,
          senderJid,
          { text: `⬇️ ${targets.map((t) => `@${bareJidId(t)}`).join(', ')} telah diturunkan menjadi anggota biasa.`, mentions: targets },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal demote admin: ${err.message}` }, m);
      }
      return true;
    }

    case 'warn': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;

      const rawTargets = resolveTargetUsers(m, msgContent, args);
      const targets = filterProtectedTargets(rawTargets, sock);
      if (!targets.length) {
        await safeReply(
          sock,
          senderJid,
          { text: rawTargets.length ? '🛡️ Tidak dapat memberi warn kepada *Bot* atau *Owner Bot*!' : `Tag atau reply pesan anggota yang ingin diberi peringatan.\nContoh: *${config.prefix}warn @user spam*` },
          m
        );
        return true;
      }
      const target = targets[0];
      const reason = args.filter((a) => !a.startsWith('@')).join(' ').trim() || 'Melanggar aturan grup';
      const { count, shouldKick } = addUserWarn(senderJid, target);

      if (shouldKick) {
        if (roles.isBotAdmin) {
          await sock.groupParticipantsUpdate(senderJid, [target], 'remove').catch(() => {});
          groupCache.del(senderJid);
          await safeReply(
            sock,
            senderJid,
            { text: `🚫 @${bareJidId(target)} telah mencapai *3/3 peringatan* (${reason}) dan otomatis dikeluarkan!`, mentions: [target] },
            m
          );
        } else {
          await safeReply(
            sock,
            senderJid,
            { text: `⚠️ @${bareJidId(target)} mencapai *3/3 peringatan* (${reason}), namun bot belum menjadi Admin untuk auto-kick.`, mentions: [target] },
            m
          );
        }
      } else {
        await safeReply(
          sock,
          senderJid,
          { text: `⚠️ *PERINGATAN (${count}/3)* untuk @${bareJidId(target)}\n📝 *Alasan:* ${reason}\n_3 kali peringatan = Auto-Kick!_`, mentions: [target] },
          m
        );
      }
      return true;
    }

    case 'unwarn':
    case 'resetwarn': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;

      const targets = resolveTargetUsers(m, msgContent, args);
      if (!targets.length) {
        await safeReply(sock, senderJid, { text: `Tag atau reply anggota untuk menghapus peringatannya.` }, m);
        return true;
      }
      const rem = clearUserWarn(senderJid, targets[0], command === 'unwarn');
      await safeReply(
        sock,
        senderJid,
        { text: `✔ Peringatan untuk @${bareJidId(targets[0])} diperbarui. Sisa warn: *${rem}/3*.`, mentions: [targets[0]] },
        m
      );
      return true;
    }

    case 'listwarn': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      const s = getGroupSettings(senderJid);
      const entries = Object.entries(s.warns);
      if (!entries.length) {
        await safeReply(sock, senderJid, { text: '✅ Tidak ada anggota yang memiliki peringatan di grup ini.' }, m);
        return true;
      }
      const mentions = entries.map(([id]) => `${id}@s.whatsapp.net`);
      const list = entries.map(([id, cnt]) => `• @${id} — *${cnt}/3*`).join('\n');
      await safeReply(sock, senderJid, { text: `⚠️ *DAFTAR PERINGATAN GRUP*\n\n${list}`, mentions }, m);
      return true;
    }

    case 'muteuser':
    case 'unmuteuser': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (command === 'muteuser' && !(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const rawTargets = resolveTargetUsers(m, msgContent, args);
      const isMute = command === 'muteuser';
      const targets = isMute ? filterProtectedTargets(rawTargets, sock) : rawTargets;
      if (!targets.length) {
        await safeReply(
          sock,
          senderJid,
          { text: rawTargets.length && isMute ? '🛡️ Tidak dapat me-mute *Bot* atau *Owner Bot*!' : `Tag atau reply pesan anggota yang ingin di-${isMute ? 'mute' : 'unmute'}.` },
          m
        );
        return true;
      }
      for (const t of targets) {
        setMutedUser(senderJid, t, isMute);
      }
      await safeReply(
        sock,
        senderJid,
        {
          text: isMute
            ? `🔇 ${targets.map((t) => `@${bareJidId(t)}`).join(', ')} telah di-*Shadow Mute*! Semua pesan barunya di grup akan otomatis dihapus bot.`
            : `🔊 ${targets.map((t) => `@${bareJidId(t)}`).join(', ')} telah dibuka dari Shadow Mute.`,
          mentions: targets
        },
        m
      );
      return true;
    }

    case 'listmute': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      const s = getGroupSettings(senderJid);
      if (!s.mutedUsers.length) {
        await safeReply(sock, senderJid, { text: '🔊 Tidak ada anggota yang sedang di-Shadow Mute.' }, m);
        return true;
      }
      const mentions = s.mutedUsers.map((id) => `${id}@s.whatsapp.net`);
      const list = s.mutedUsers.map((id) => `• @${id}`).join('\n');
      await safeReply(sock, senderJid, { text: `🔇 *DAFTAR SHADOW MUTE*\n\n${list}`, mentions }, m);
      return true;
    }

    case 'del':
    case 'delete':
    case 'hapus': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const ctx = msgContent.extendedTextMessage?.contextInfo;
      if (!ctx?.stanzaId) {
        await safeReply(sock, senderJid, { text: `Balas/reply pesan yang ingin dihapus dengan mengetik *${config.prefix}del*` }, m);
        return true;
      }
      try {
        await sock.sendMessage(senderJid, {
          delete: {
            remoteJid: senderJid,
            fromMe: isBotSelfParticipant(ctx.participant, sock),
            id: ctx.stanzaId,
            participant: ctx.participant
          }
        });
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal menghapus pesan: ${err.message}` }, m);
      }
      return true;
    }

    case 'group': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya bisa digunakan di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const subCmd = args[0]?.toLowerCase();
      try {
        if (subCmd === 'open' || subCmd === 'buka') {
          await sock.groupSettingUpdate(senderJid, 'not_announcement');
          await safeReply(sock, senderJid, { text: '🔓 Grup telah *DIBUKA*. Semua member dapat mengirim pesan.' }, m);
        } else if (subCmd === 'close' || subCmd === 'tutup') {
          await sock.groupSettingUpdate(senderJid, 'announcement');
          await safeReply(sock, senderJid, { text: '🔒 Grup telah *DITUTUP*. Hanya admin yang dapat mengirim pesan.' }, m);
        } else {
          await safeReply(
            sock,
            senderJid,
            { text: `Pilihan perintah:\n• *${config.prefix}group open* (Buka grup)\n• *${config.prefix}group close* (Tutup grup)` },
            m
          );
        }
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah pengaturan grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'lockinfo': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const mode = args[0]?.toLowerCase();
      if (mode !== 'on' && mode !== 'off') {
        await safeReply(sock, senderJid, { text: `Gunakan *${config.prefix}lockinfo on* (hanya admin ubah info) atau *off*` }, m);
        return true;
      }
      try {
        await sock.groupSettingUpdate(senderJid, mode === 'on' ? 'locked' : 'unlocked');
        await safeReply(
          sock,
          senderJid,
          { text: mode === 'on' ? '🔒 Edit info grup (nama/foto/deskripsi) kini *DIKUNCI* khusus Admin.' : '🔓 Semua member kini bisa mengubah info grup.' },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah izin info grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'setname':
    case 'setjudul': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const newName = args.join(' ').trim();
      if (!newName) {
        await safeReply(sock, senderJid, { text: `Contoh: *${config.prefix}setname Komunitas Keren*` }, m);
        return true;
      }
      try {
        await sock.groupUpdateSubject(senderJid, newName);
        groupCache.del(senderJid);
        await safeReply(sock, senderJid, { text: `✔ Nama grup berhasil diubah menjadi: *${newName}*` }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah nama grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'setdesc': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const newDesc = args.join(' ').trim();
      if (!newDesc) {
        await safeReply(sock, senderJid, { text: `Contoh: *${config.prefix}setdesc Patuhi aturan grup dan saling menghormati!*` }, m);
        return true;
      }
      try {
        await sock.groupUpdateDescription(senderJid, newDesc);
        groupCache.del(senderJid);
        await safeReply(sock, senderJid, { text: `✔ Deskripsi grup berhasil diperbarui!` }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah deskripsi grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'setppgrup': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const targetImg = msgContent.imageMessage || quoted?.imageMessage;
      if (!targetImg) {
        await safeReply(sock, senderJid, { text: `Kirim atau reply foto dengan ketik *${config.prefix}setppgrup*` }, m);
        return true;
      }
      try {
        const imgBuf = await downloadMedia(targetImg, 'image');
        await updateGroupPictureWithFfmpeg(sock, senderJid, imgBuf);
        await safeReply(sock, senderJid, { text: '✔ Foto profil grup berhasil diperbarui!' }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah foto profil grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'ephemeral': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const opt = args[0]?.toLowerCase();
      const map = { '24h': 86400, '1d': 86400, '7d': 604800, '90d': 7776000, 'off': 0, '0': 0 };
      if (!(opt in map)) {
        await safeReply(sock, senderJid, { text: `⏱️ *ATUR PESAN SEMENTARA*\nPilih salah satu:\n• *${config.prefix}ephemeral 24h*\n• *${config.prefix}ephemeral 7d*\n• *${config.prefix}ephemeral 90d*\n• *${config.prefix}ephemeral off*` }, m);
        return true;
      }
      try {
        await sock.groupToggleEphemeral(senderJid, map[opt]);
        groupCache.del(senderJid);
        await safeReply(sock, senderJid, { text: opt === 'off' || opt === '0' ? '⏱️ Pesan sementara grup telah *DIMATIKAN*.' : `⏱️ Pesan sementara grup diatur ke *${opt}*.` }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah pesan sementara: ${err.message}` }, m);
      }
      return true;
    }

    case 'addmode': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const mode = args[0]?.toLowerCase();
      if (mode !== 'admin' && mode !== 'all') {
        await safeReply(sock, senderJid, { text: `Gunakan *${config.prefix}addmode admin* (hanya admin boleh add) atau *${config.prefix}addmode all*` }, m);
        return true;
      }
      try {
        await sock.groupMemberAddMode(senderJid, mode === 'admin' ? 'admin_add' : 'all_member_add');
        await safeReply(sock, senderJid, { text: mode === 'admin' ? '🛡️ Sekarang hanya *Admin* yang dapat menambahkan anggota baru.' : '👥 Semua anggota sekarang diizinkan menambah peserta.' }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah mode tambah anggota: ${err.message}` }, m);
      }
      return true;
    }

    case 'approve': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const mode = args[0]?.toLowerCase();
      if (mode !== 'on' && mode !== 'off') {
        await safeReply(sock, senderJid, { text: `Gunakan *${config.prefix}approve on* (wajib ACC admin untuk masuk) atau *${config.prefix}approve off*` }, m);
        return true;
      }
      try {
        await sock.groupJoinApprovalMode(senderJid, mode);
        groupCache.del(senderJid);
        await safeReply(sock, senderJid, { text: mode === 'on' ? '🛂 Mode Persetujuan Masuk Grup *DIAKTIFKAN*. Orang baru masuk antrean persetujuan.' : '🔓 Mode Persetujuan Masuk Grup *DIMATIKAN*.' }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah mode persetujuan masuk: ${err.message}` }, m);
      }
      return true;
    }

    case 'reqlist': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      try {
        const list = await sock.groupRequestParticipantsList(senderJid);
        if (!list?.length) {
          await safeReply(sock, senderJid, { text: '📭 Tidak ada antrean permintaan masuk grup saat ini.' }, m);
          return true;
        }
        const txt = list.map((r, i) => `${i + 1}. @${bareJidId(r.jid)}`).join('\n');
        await safeReply(
          sock,
          senderJid,
          {
            text: `🛂 *ANTREAN PERMINTAAN MASUK (${list.length})*\n\n${txt}\n\n_Ketik *${config.prefix}reqacc all* untuk terima semua atau *${config.prefix}reqtolak all* untuk tolak semua._`,
            mentions: list.map((r) => r.jid)
          },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal membaca antrean masuk: ${err.message}` }, m);
      }
      return true;
    }

    case 'reqacc':
    case 'reqtolak': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const action = command === 'reqacc' ? 'approve' : 'reject';
      try {
        const pending = await sock.groupRequestParticipantsList(senderJid);
        if (!pending?.length) {
          await safeReply(sock, senderJid, { text: '📭 Antrean permintaan masuk kosong.' }, m);
          return true;
        }
        let targets = [];
        if (args[0]?.toLowerCase() === 'all' || !args.length) {
          targets = pending.map((p) => p.jid);
        } else {
          targets = resolveTargetUsers(m, msgContent, args);
        }
        if (!targets.length) {
          await safeReply(sock, senderJid, { text: `Ketik *${config.prefix}${command} all* atau sebutkan nomornya.` }, m);
          return true;
        }
        await sock.groupRequestParticipantsUpdate(senderJid, targets, action);
        groupCache.del(senderJid);
        await safeReply(
          sock,
          senderJid,
          { text: `${action === 'approve' ? '✅ Menyetujui' : '❌ Menolak'} *${targets.length}* permintaan masuk grup.` },
          m
        );
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal memproses antrean masuk: ${err.message}` }, m);
      }
      return true;
    }

    case 'linkgrup':
    case 'linkgc': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      try {
        const code = await sock.groupInviteCode(senderJid);
        await safeReply(sock, senderJid, { text: `🔗 *LINK UNDANGAN GRUP*\n\nhttps://chat.whatsapp.com/${code}` }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengambil link grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'resetlink':
    case 'revokelink': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      try {
        const newCode = await sock.groupRevokeInvite(senderJid);
        await safeReply(sock, senderJid, { text: `🔄 *LINK GRUP BERHASIL DIRESET!*\n\nLink baru:\nhttps://chat.whatsapp.com/${newCode}` }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mereset link grup: ${err.message}` }, m);
      }
      return true;
    }

    case 'pin':
    case 'unpin': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;
      if (!(await requireBotAdmin(sock, senderJid, roles, m))) return true;

      const ctx = msgContent.extendedTextMessage?.contextInfo;
      if (!ctx?.stanzaId) {
        await safeReply(sock, senderJid, { text: `Reply pesan yang ingin di-${command} dengan ketik *${config.prefix}${command}*` }, m);
        return true;
      }
      try {
        const key = {
          remoteJid: senderJid,
          fromMe: isBotSelfParticipant(ctx.participant, sock),
          id: ctx.stanzaId,
          participant: ctx.participant
        };
        await sock.sendMessage(senderJid, {
          pin: key,
          type: command === 'pin' ? 1 : 2,
          time: 604800 // 7 Hari
        });
        await safeReply(sock, senderJid, { text: command === 'pin' ? '📌 Pesan berhasil disematkan (7 hari)!' : '📍 Sematan pesan dilepas.' }, m);
      } catch (err) {
        await safeReply(sock, senderJid, { text: `✖ Gagal mengubah sematan pesan: ${err.message}` }, m);
      }
      return true;
    }

    case 'setwelcome':
    case 'setgoodbye': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;

      const newTxt = args.join(' ').trim();
      if (!newTxt) {
        await safeReply(
          sock,
          senderJid,
          { text: `Contoh:\n*${config.prefix}${command} Halo {user}, selamat datang di {group} (member ke-{count})!*` },
          m
        );
        return true;
      }
      const field = command === 'setwelcome' ? 'welcomeText' : 'goodbyeText';
      updateGroupSetting(senderJid, field, newTxt);
      await safeReply(sock, senderJid, { text: `✔ Teks *${command === 'setwelcome' ? 'Welcome' : 'Goodbye'}* berhasil diperbarui!` }, m);
      return true;
    }

    case 'poll':
    case 'quiz': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      if (!(await requireGroupAdmin(sock, senderJid, roles, m))) return true;

      const raw = args.join(' ').split('|').map((v) => v.trim()).filter(Boolean);
      if (raw.length < 3) {
        await safeReply(
          sock,
          senderJid,
          {
            text: command === 'poll'
              ? `📊 *BUAT POLLING GRUP*\nFormat: *${config.prefix}poll Judul|Opsi1|Opsi2|Opsi3*\nContoh: *${config.prefix}poll Mabar jam berapa?|Jam 8|Jam 9|Skip*`
              : `🧠 *BUAT KUIS GRUP*\nFormat: *${config.prefix}quiz Pertanyaan|JawabanBenar|Salah1|Salah2*\nContoh: *${config.prefix}quiz Ibu kota Jepang?|Tokyo|Osaka|Kyoto*`
          },
          m
        );
        return true;
      }

      const title = raw[0];
      const options = raw.slice(1, 13);
      if (command === 'quiz') {
        await sock.sendMessage(senderJid, {
          poll: {
            name: title,
            values: options,
            selectableCount: 1,
            pollType: 1,
            correctAnswer: options[0]
          }
        });
      } else {
        await sock.sendMessage(senderJid, {
          poll: {
            name: title,
            values: options,
            selectableCount: 1
          }
        });
      }
      return true;
    }

    case 'infogrup':
    case 'grupinfo':
    case 'groupinfo': {
      if (!isGroup) {
        await safeReply(sock, senderJid, { text: 'Perintah ini hanya berlaku di dalam grup!' }, m);
        return true;
      }
      const s = getGroupSettings(senderJid);
      const total = groupMetadata?.participants?.length || 0;
      const adminCount = (groupMetadata?.participants || []).filter((p) => p.admin).length;
      const eph = groupMetadata?.ephemeralDuration ? `${Math.round(groupMetadata.ephemeralDuration / 86400)} hari` : 'Mati';
      const flag = (v) => (v ? '✅ ON' : '❌ OFF');

      const info =
        `📊 *SUPER-ADMIN GROUP PANEL*\n\n` +
        `🏷️ *Nama:* ${groupMetadata?.subject || '-'}\n` +
        `👥 *Anggota:* ${total} (${adminCount} Admin)\n` +
        `🤖 *Status Bot:* ${roles.isBotAdmin ? 'Admin ✅' : 'Bukan Admin ⚠️'} | *Respon Grup:* ${s.botEnabled !== false ? 'AKTIF ✅' : 'NONAKTIF 🔕'}\n` +
        `🔒 *Edit Info:* ${groupMetadata?.restrict ? 'Hanya Admin' : 'Semua'} | *Chat:* ${groupMetadata?.announce ? 'Tertutup' : 'Terbuka'}\n` +
        `🛂 *Approve Masuk:* ${groupMetadata?.joinApprovalMode ? 'Aktif' : 'Mati'} | *Pesan Sementara:* ${eph}\n\n` +
        `🛡️ *Auto-Moderation 24/7:*\n` +
        `• Anti-Link: ${flag(s.antilink)}\n` +
        `• Anti-Toxic: ${flag(s.antitoxic)}\n` +
        `• Anti-Virtex: ${flag(s.antivirtex)}\n` +
        `• Anti-Tagall: ${flag(s.antitagall)}\n` +
        `• Anti-Delete: ${flag(s.antidelete)}\n` +
        `• Welcome: ${flag(s.welcome)} | Goodbye: ${flag(s.goodbye)}\n\n` +
        `🔇 *Shadow Mute:* ${s.mutedUsers.length} user | ⚠️ *Warn Aktif:* ${Object.keys(s.warns).length} user`;

      await safeReply(sock, senderJid, { text: info }, m);
      return true;
    }

    case 'botkeluar': {
      if (!isGroup) return false;
      if (!roles.isOwnerUser) {
        await safeReply(sock, senderJid, { text: '🔒 Hanya Owner Bot yang dapat mengeluarkan bot.' }, m);
        return true;
      }
      await safeReply(sock, senderJid, { text: '👋 Pamit undur diri dari grup ini. Sampai jumpa!' }, m);
      await sock.groupLeave(senderJid);
      groupCache.del(senderJid);
      return true;
    }

    default:
      return false;
  }
}
