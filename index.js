import './logger.js';
import { Client, GatewayIntentBits } from 'discord.js';
import { createClient } from '@supabase/supabase-js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID } = process.env;
for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID })) {
  if (!v) { console.error('Missing env var: ' + k); process.exit(1); }
}

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const RANK = { member: 1, officer: 2, admin: 3 };
let running = false, timer = null;

async function sync() {
  if (running) return;
  running = true;
  try {
    const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
    const members = await guild.members.fetch();
    await guild.roles.fetch();

    // 1) رتب السيرفر (تظهر بصفحة الصلاحيات في الموقع)
    const roles = guild.roles.cache
      .filter(r => r.id !== guild.id && !r.managed)
      .map(r => ({ role_id: r.id, name: r.name, color: r.color, position: r.position }));
    if (roles.length) {
      const { error } = await sb.from('guild_roles').upsert(roles);
      if (error) throw error;
    }
    const liveIds = new Set(roles.map(r => r.role_id));
    const { data: old } = await sb.from('guild_roles').select('role_id');
    const gone = (old || []).map(r => r.role_id).filter(id => !liveIds.has(id));
    if (gone.length) await sb.from('guild_roles').delete().in('role_id', gone);

    // 2) الصلاحيات اللي ضبطتها من الموقع
    const { data: perms } = await sb.from('role_permissions').select('*');
    if (!perms || !perms.length) { console.log('Roles synced. No permissions set yet, skipping members.'); return; }
    const levelByRole = Object.fromEntries(perms.map(p => [p.role_id, p.level]));

    const { data: locked } = await sb.from('staff').select('discord_id').eq('locked', true);
    const lockedIds = new Set((locked || []).map(l => l.discord_id));

    // 3) الأفراد والصلاحيات
    const memberRows = [], staffRows = [], seen = new Set();
    for (const m of members.values()) {
      if (m.user.bot) continue;
      let best = null;
      for (const rid of m.roles.cache.keys()) {
        const lv = levelByRole[rid];
        if (lv && (!best || RANK[lv] > RANK[best])) best = lv;
      }
      if (!best) continue;
      seen.add(m.id);
      memberRows.push({
        discord_id: m.id,
        name: m.displayName,
        avatar: m.displayAvatarURL({ size: 128 }),
        active: true,
        updated_at: new Date().toISOString()
      });
      if (best !== 'member' && !lockedIds.has(m.id)) staffRows.push({ discord_id: m.id, role: best });
    }

    for (let i = 0; i < memberRows.length; i += 500) {
      const { error } = await sb.from('members').upsert(memberRows.slice(i, i + 500));
      if (error) throw error;
    }
    if (staffRows.length) {
      const { error } = await sb.from('staff').upsert(staffRows);
      if (error) throw error;
    }

    // إيقاف اللي طلع من السيرفر أو انسحبت رتبته (الأفراد المضافين يدوي ما نلمسهم)
    const { data: act } = await sb.from('members').select('discord_id').eq('active', true).not('discord_id', 'like', 'm-%');
    const off = (act || []).map(r => r.discord_id).filter(id => !seen.has(id));
    if (off.length) await sb.from('members').update({ active: false }).in('discord_id', off);

    // سحب صلاحية الموقع ممن ما عاد عنده رتبة
    const staffIds = new Set(staffRows.map(s => s.discord_id));
    const { data: st } = await sb.from('staff').select('discord_id').eq('locked', false);
    const rm = (st || []).map(r => r.discord_id).filter(id => !staffIds.has(id));
    if (rm.length) await sb.from('staff').delete().in('discord_id', rm);

    console.log(`Synced: ${memberRows.length} members, ${staffRows.length} staff, ${roles.length} roles`);
  } catch (e) {
    console.error('Sync failed:', e.message || e);
  } finally {
    running = false;
  }
}

function later() { clearTimeout(timer); timer = setTimeout(sync, 5000); }

client.once('clientReady', () => { console.log('Bot ready: ' + client.user.tag); sync(); setInterval(sync, 5 * 60 * 1000); });
client.on('guildMemberAdd', later);
client.on('guildMemberRemove', later);
client.on('guildMemberUpdate', later);
client.on('roleCreate', later);
client.on('roleUpdate', later);
client.on('roleDelete', later);

client.login(DISCORD_BOT_TOKEN);
