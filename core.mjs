// Lógica partilhada pelo GitHub Actions (grátis) e pela função opcional do Firebase (plano Blaze).
// Não lê o site do clube: os termos de utilização do clube não o permitem sem autorização.
import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

const FD = 'https://api.football-data.org/v4';
const COMP_PT = {
  PPL: 'Liga Portugal',
  CL: 'Liga dos Campeões',
  EL: 'Liga Europa',
  ECL: 'Liga Conferência',
};
export const TICKET_WORDS = /bilhete|ingresso|mercado secund|esgot|reabert|venda de lugares|lugares extra/i;
export const BENFICA = /benfica|encarnad|águias/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lisbonDay = (d) => d.toLocaleDateString('pt-PT', { timeZone: 'Europe/Lisbon' });

async function fd(path, token) {
  const res = await fetch(`${FD}${path}`, { headers: { 'X-Auth-Token': token } });
  if (res.status === 429) {
    await sleep(65_000); // limite do plano gratuito: 10 pedidos por minuto
    return fd(path, token);
  }
  if (!res.ok) throw new Error(`football-data ${path}: HTTP ${res.status}`);
  return res.json();
}

function seasonWindow(now = new Date()) {
  const y = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return { from: `${y}-07-01`, to: `${y + 1}-06-30`, label: `${y}/${y + 1}` };
}

// ---------------------------------------------------------------- Sincronização (1x por dia)
export async function runSync(db, { footballDataToken, log = console.log }) {
  if (!footballDataToken) throw new Error('Falta FOOTBALL_DATA_TOKEN');
  const cfgRef = db.doc('config/app');

  // 1) Descobrir o Benfica na Liga Portugal (o id não muda, mas confirmamos sempre).
  const teams = await fd('/competitions/PPL/teams', footballDataToken);
  const benfica = teams.teams.find((t) => /benfica/i.test(t.name) && !/castelo|b$/i.test(t.shortName ?? ''));
  if (!benfica) throw new Error('Benfica não encontrado na Liga Portugal');

  // 2) Jogos da época, em todas as competições a que o plano dá acesso.
  const { from, to } = seasonWindow();
  const data = await fd(`/teams/${benfica.id}/matches?dateFrom=${from}&dateTo=${to}`, footballDataToken);
  const competitions = new Map();
  let count = 0;
  for (const m of data.matches ?? []) {
    const code = m.competition?.code ?? 'OUTRA';
    competitions.set(code, COMP_PT[code] ?? m.competition?.name ?? code);
    const ref = db.doc(`matches/fd-${m.id}`);
    const snap = await ref.get();
    const kickoff = new Date(m.utcDate);
    const isHome = m.homeTeam?.id === benfica.id;
    const ft = m.score?.fullTime;
    const base = {
      competition: code,
      competitionName: COMP_PT[code] ?? m.competition?.name ?? code,
      round: m.matchday ? `J${m.matchday}` : (m.stage ?? '').replace(/_/g, ' ').toLowerCase(),
      home: m.homeTeam?.shortName ?? m.homeTeam?.name ?? 'A definir',
      away: m.awayTeam?.shortName ?? m.awayTeam?.name ?? 'A definir',
      isHome,
      venue: isHome ? 'Estádio da Luz' : (m.venue ?? ''),
      status: m.status,
      score: ft && ft.home != null ? `${ft.home}-${ft.away}` : null,
      source: 'football-data',
      updatedAt: FieldValue.serverTimestamp(),
    };
    // "TIMED" = hora oficial marcada; "SCHEDULED" = só a data/hora provisória.
    const timing = { kickoff: Timestamp.fromDate(kickoff), timeConfirmed: m.status !== 'SCHEDULED' };
    if (!snap.exists) {
      await ref.set({ ...base, ...timing, ticketStatus: 'desconhecido' });
    } else {
      // Se o admin corrigiu a data/hora à mão, não a substituímos.
      await ref.set(snap.get('manualOverride') ? base : { ...base, ...timing }, { merge: true });
    }
    count++;
  }

  // 3) Tabelas das competições em formato de liga.
  for (const code of competitions.keys()) {
    try {
      const st = await fd(`/competitions/${code}/standings`, footballDataToken);
      const total = (st.standings ?? []).filter((s) => s.type === 'TOTAL');
      if (!total.length) continue;
      const table = total.find((s) => s.table.some((r) => r.team?.id === benfica.id)) ?? total[0];
      await db.doc(`standings/${code}`).set({
        name: competitions.get(code),
        stage: table.stage ?? null,
        rows: table.table.map((r) => ({
          position: r.position,
          team: r.team?.shortName ?? r.team?.name,
          played: r.playedGames,
          won: r.won,
          draw: r.draw,
          lost: r.lost,
          goalDiff: r.goalDifference,
          points: r.points,
        })),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (e) {
      log(`Sem tabela para ${code}: ${e.message}`); // taças não têm tabela
    }
  }

  await cfgRef.set({ lastSyncAt: FieldValue.serverTimestamp(), lastError: null }, { merge: true });
  await updateMatchDay(db);
  log(`Sincronizados ${count} jogos; competições: ${[...competitions.values()].join(', ')}`);
}

async function updateMatchDay(db) {
  const now = new Date();
  const start = new Date(now.getTime() - 36 * 3600_000);
  const end = new Date(now.getTime() + 36 * 3600_000);
  const snap = await db.collection('matches').where('kickoff', '>=', start).where('kickoff', '<=', end).get();
  const today = lisbonDay(now);
  const matchDay = snap.docs.some((d) => lisbonDay(d.get('kickoff').toDate()) === today);
  await db.doc('config/app').set({ matchDay }, { merge: true });
}

// ---------------------------------------------------------------- Alertas
async function recipients(db, kind) {
  const users = await db.collection('users').get();
  return users.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((u) => u.consentAt && u.pushTokens?.length && u.sections?.bilhetes !== false)
    .filter((u) => (kind === 'open' ? u.prefs?.alertOpen !== false : kind === 'extra' ? u.prefs?.alertExtra !== false : true));
}

function fitsPrefs(match, prefs) {
  const ranges = match?.priceRanges ?? [];
  if (!ranges.length || !prefs) return true;
  return ranges.some((r) => (!prefs.stands?.length || prefs.stands.includes(r.stand)) && r.min <= (prefs.maxPrice ?? Infinity));
}

async function push(db, messaging, users, title, body, url = '/bilhetes') {
  const tokens = users.flatMap((u) => (u.pushTokens ?? []).map((t) => ({ uid: u.id, ...t })));
  if (!tokens.length) return 0;
  let sent = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    const res = await messaging.sendEachForMulticast({
      tokens: batch.map((t) => t.token),
      notification: { title, body },
      data: { url },
      android: { priority: 'high', notification: { channelId: 'bilhetes', sound: 'default' } },
      webpush: { headers: { Urgency: 'high' }, fcmOptions: { link: url } },
    });
    sent += res.successCount;
    // Limpa tokens inválidos (app desinstalada, permissão retirada).
    await Promise.all(
      res.responses.map((r, j) => {
        const code = r.error?.code ?? '';
        if (!r.success && /registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) {
          const t = batch[j];
          return db.doc(`users/${t.uid}`).update({ pushTokens: FieldValue.arrayRemove({ token: t.token, platform: t.platform }) }).catch(() => {});
        }
        return null;
      }),
    );
  }
  return sent;
}

// ---------------------------------------------------------------- RSS de notícias
/** Tipo de anúncio. A reabertura e o mercado secundário vêm primeiro: "esgotado, mas abre o mercado secundário" deve alertar. */
export function statusFromText(t) {
  if (/mercado secund/i.test(t)) return 'mercado_secundario';
  if (/reab(r|ert)|lugares extra|bilhetes extra|mais bilhetes|novos bilhetes|nova fase de venda/i.test(t)) return 'reabertura';
  if (/esgot/i.test(t)) return 'esgotado';
  if (/à venda|a venda|arranca a venda|início da venda|começa(m)? a ser vendidos|venda de bilhetes|vendas? (abre|arranca|começa)/i.test(t)) return 'a_venda';
  return 'em_breve';
}

/** Diz se uma notícia é um anúncio de bilhetes do Benfica. */
export const isTicketNews = (text) => BENFICA.test(text) && TICKET_WORDS.test(text);

const GENERIC = /^(fc|cf|cd|sc|sl|ud|ac|gd|cs|sad|clube|club|sporting|futebol|de|do|da)$/i;
const strip = (x) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
/** Jogo em casa a que a notícia se refere (pela palavra mais distintiva do adversário). */
export function matchForText(text, home) {
  const t = strip(text);
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const m of home) {
    const words = strip(m.away).split(/[\s.\-]+/).filter((w) => w.length >= 3 && !GENERIC.test(w));
    if (words.some((w) => new RegExp(`\\b${esc(w)}`, 'i').test(t))) return m;
  }
  return null;
}

/** Lê um feed RSS/Atom e devolve as notícias. Lança erro se o endereço falhar. */
export async function readFeed(url) {
  const parser = new XMLParser({ ignoreAttributes: false });
  const res = await fetch(url, { headers: { 'User-Agent': 'Golorioso/1.0 (app pessoal; leitor RSS)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = parser.parse(await res.text());
  if (!xml?.rss && !xml?.feed) throw new Error('não é um feed RSS/Atom');
  const raw = xml?.rss?.channel?.item ?? xml?.feed?.entry ?? [];
  return (Array.isArray(raw) ? raw : [raw]).map((it) => ({
    title: String(it.title?.['#text'] ?? it.title ?? ''),
    summary: String(it.description ?? it.summary ?? '').replace(/<[^>]+>/g, ' '),
    link: typeof it.link === 'string' ? it.link : (it.link?.['@_href'] ?? ''),
    date: new Date(it.pubDate ?? it.updated ?? it.published ?? Date.now()),
    feed: url,
  }));
}

async function readFeeds(feeds, log) {
  const items = [];
  for (const url of feeds) {
    try {
      items.push(...(await readFeed(url)));
    } catch (e) {
      log(`RSS ${url}: ${e.message}`);
    }
  }
  return items;
}

/** Nome da fonte para mostrar na app. */
export function sourceName(item) {
  const g = /news\.google\./.test(item.feed ?? '') ? item.title.match(/\s[-–]\s([^-–]+)$/) : null;
  if (g) return g[1].trim();
  try {
    return new URL(item.link || item.feed).hostname.replace(/^www\./, '');
  } catch {
    return 'notícia';
  }
}

/**
 * Lê as fontes, guarda o estado de cada uma (Definições) e as notícias de bilhetes (ecrã Bilhetes).
 * notify=true (serviço): envia alertas das notícias dos últimos 3 dias ainda não alertadas.
 * notify=false (teste): só mostra na app, sem alertas.
 */
export async function processFeeds(db, messaging, { feeds, home, notify, days = 3, log = console.log }) {
  if (!feeds.length) return { status: [], news: [] };
  const now = new Date();
  const status = [];
  const found = [];
  for (const url of feeds) {
    try {
      const items = await readFeed(url);
      const latest = items.reduce((a, i) => (i.date > a ? i.date : a), new Date(0));
      status.push({ url, ok: true, count: items.length, latest: items.length ? Timestamp.fromDate(latest) : null, error: null });
      found.push(...items.filter((i) => now - i.date < days * 864e5 && isTicketNews(`${i.title} ${i.summary}`)));
    } catch (e) {
      status.push({ url, ok: false, count: 0, latest: null, error: String(e.message).slice(0, 120) });
      log(`RSS ${url}: ${e.message}`);
    }
  }
  await db.doc('config/app').set({ feedStatus: status, feedsCheckedAt: FieldValue.serverTimestamp() }, { merge: true });

  for (const item of found) {
    const id = createHash('sha1').update(item.link || item.title).digest('hex').slice(0, 20);
    const ref = db.doc(`ticketNews/${id}`);
    const prev = await ref.get();
    if (prev.exists && (prev.get('notified') || !notify)) continue;
    const text = `${item.title} ${item.summary}`;
    const st = statusFromText(text);
    const match = matchForText(text, home) ?? home[0] ?? null;
    const data = {
      title: item.title.slice(0, 300),
      summary: item.summary.replace(/\s+/g, ' ').trim().slice(0, 300),
      link: item.link,
      source: sourceName(item),
      date: Timestamp.fromDate(item.date),
      status: st,
      matchId: match?.id ?? null,
      matchLabel: match ? `${match.home} — ${match.away}` : null,
      notified: prev.exists ? !!prev.get('notified') : false,
      createdAt: prev.exists ? prev.get('createdAt') : FieldValue.serverTimestamp(),
    };
    const recent = now - item.date < 3 * 864e5;
    if (notify && recent && match) {
      await match.ref.set(
        { ticketStatus: st, ticketNews: { title: item.title, link: item.link, at: Timestamp.fromDate(item.date) } },
        { merge: true },
      );
      if (st !== 'esgotado') {
        const kind = st === 'reabertura' || st === 'mercado_secundario' ? 'extra' : 'open';
        const users = (await recipients(db, kind)).filter((u) => fitsPrefs(match, u.prefs));
        const n = await push(db, messaging, users, `Bilhetes: ${match.home} — ${match.away}`, item.title, `/pronto/${match.id}`);
        log(`Notícia "${item.title}" → ${st}, ${n} alertas`);
      }
      data.notified = true;
    }
    await ref.set(data);
  }
  return { status, news: found };
}

// ---------------------------------------------------------------- Verificação de bilhetes
export async function runTickets(db, messaging, { provider, force = false, log = console.log }) {
  const cfgRef = db.doc('config/app');
  const cfg = (await cfgRef.get()).data() ?? {};
  const active = cfg.monitorProvider ?? 'github';
  if (!force && active !== provider) {
    log(`Serviço ativo é "${active}"; este (${provider}) não faz nada.`);
    return;
  }
  const errors = [];
  const now = new Date();

  // Jogos em casa ainda por jogar
  const upcoming = (
    await db.collection('matches').where('kickoff', '>=', new Date(now.getTime() - 3 * 3600_000)).orderBy('kickoff').limit(40).get()
  ).docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
  const home = upcoming.filter((m) => m.isHome);

  // 1) Alertas pedidos pelo administrador
  const pending = await db.collection('alerts').where('sent', '==', false).limit(20).get();
  for (const a of pending.docs) {
    const match = upcoming.find((m) => m.id === a.get('matchId'));
    const users = (await recipients(db, 'any')).filter((u) => fitsPrefs(match, u.prefs));
    const n = await push(db, messaging, users, a.get('title'), a.get('body'), match ? `/pronto/${match.id}` : '/bilhetes');
    await a.ref.update({ sent: true, sentAt: FieldValue.serverTimestamp(), delivered: n });
    log(`Alerta do admin enviado a ${n} dispositivos`);
  }

  // 2) Notícias (RSS configurados pelo admin)
  await processFeeds(db, messaging, { feeds: cfg.newsFeeds ?? [], home, notify: true, days: 3, log });

  // 3) Lembretes 10 minutos antes e à hora de abertura
  for (const m of home) {
    const opens = m.ticketOpensAt?.toDate?.();
    if (!opens) continue;
    const diff = opens - now;
    const kind = m.ticketStatus === 'reabertura' || m.ticketStatus === 'mercado_secundario' ? 'extra' : 'open';
    if (diff > 0 && diff <= 12 * 60_000 && !m.reminded10) {
      const users = (await recipients(db, kind)).filter((u) => fitsPrefs(m, u.prefs));
      await push(db, messaging, users, `Abre às ${opens.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' })}`, `${m.home} — ${m.away}: prepare a compra no site do clube.`, `/pronto/${m.id}`);
      await m.ref.update({ reminded10: true });
    }
    if (diff <= 0 && diff > -10 * 60_000 && !m.remindedOpen) {
      const users = (await recipients(db, kind)).filter((u) => fitsPrefs(m, u.prefs));
      await push(db, messaging, users, 'Bilhetes à venda agora', `${m.home} — ${m.away}`, `/pronto/${m.id}`);
      await m.ref.update({ remindedOpen: true });
    }
  }

  await updateMatchDay(db).catch((e) => errors.push(e.message));
  await cfgRef.set(
    { lastTicketCheckAt: FieldValue.serverTimestamp(), lastError: errors.length ? errors.join('; ').slice(0, 300) : null },
    { merge: true },
  );
}
