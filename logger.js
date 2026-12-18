import { createClient } from '@supabase/supabase-js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DISCORD_LOG_WEBHOOK_URL } = process.env;

if (!DISCORD_LOG_WEBHOOK_URL) {
  console.log('Logger: DISCORD_LOG_WEBHOOK_URL is not set, log channel disabled');
} else {
  start();
}

function start() {
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  let lastId = null, lastDel = new Date().toISOString(), busy = false;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const isDiscordId = id => /^\d+$/.test(String(id));

  async function post(embed, retry = true) {
    const res = await fetch(DISCORD_LOG_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } })
    });
    if (res.status === 429 && retry) {
      const j = await res.json().catch(() => ({}));
      await sleep(Math.ceil((j.retry_after || 1) * 1000) + 200);
      return post(embed, false);
    }
    if (!res.ok) console.error('Logger: webhook failed with status ' + res.status);
  }

  async function names(ids) {
    const manual = [...new Set(ids.filter(id => id && !isDiscordId(id)))];
    if (!manual.length) return {};
    const { data } = await sb.from('members').select('discord_id,name').in('discord_id', manual);
    return Object.fromEntries((data || []).map(m => [m.discord_id, m.name]));
  }

  async function send(rows, undo) {
    const nm = await names(rows.flatMap(r => [r.member_id, r.added_by, r.deleted_by]));
    const who = id => !id ? '-' : isDiscordId(id) ? '<@' + id + '>' : (nm[id] || id);

    const groups = new Map();
    for (const r of rows) {
      const key = r.batch_id || 'single-' + r.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }

    for (const g of groups.values()) {
      const f = g[0];
      const fields = [
        { name: g.length > 1 ? 'الأفراد (' + g.length + ')' : 'الفرد', value: g.map(r => who(r.member_id)).join(' ').slice(0, 1000) },
        { name: 'الإجراء', value: f.action_name + (f.quantity > 1 ? ' ×' + f.quantity : ''), inline: true },
        { name: 'النقاط' + (g.length > 1 ? ' (لكل فرد)' : ''), value: String(f.points), inline: true }
      ];
      if (f.ticket) fields.push({ name: 'التكت', value: String(f.ticket).slice(0, 200), inline: true });
      fields.push({ name: undo ? 'تراجع بواسطة' : 'أضافها', value: who(undo ? f.deleted_by : f.added_by), inline: true });

      await post({
        title: undo ? '↩️ تراجع عن نقاط' : '✅ إضافة نقاط',
        color: undo ? 0xef5b5b : 0x35c48b,
        fields,
        timestamp: new Date().toISOString()
      });
      await sleep(600);
    }
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (lastId === null) {
        const { data } = await sb.from('point_logs').select('id').order('id', { ascending: false }).limit(1);
        lastId = data && data.length ? data[0].id : 0;
        console.log('Logger started, watching after log #' + lastId);
        return;
      }

      const { data: added, error: e1 } = await sb.from('point_logs').select('*').gt('id', lastId).order('id').limit(100);
      if (e1) throw e1;
      if (added && added.length) {
        lastId = added[added.length - 1].id;
        await send(added, false);
      }

      const { data: undone, error: e2 } = await sb.from('point_logs').select('*').gt('deleted_at', lastDel).order('deleted_at').limit(100);
      if (e2) throw e2;
      if (undone && undone.length) {
        lastDel = undone[undone.length - 1].deleted_at;
        await send(undone, true);
      }
    } catch (e) {
      console.error('Logger error:', e.message || e);
    } finally {
      busy = false;
    }
  }

  tick();
  setInterval(tick, 10000);
}
