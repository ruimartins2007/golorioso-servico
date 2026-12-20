// Uso: node run.mjs sync | tickets [--force]
// Credenciais por variáveis de ambiente (segredos do GitHub):
//   FIREBASE_SERVICE_ACCOUNT  conteúdo JSON da conta de serviço do Firebase
//   FOOTBALL_DATA_TOKEN       token gratuito de football-data.org
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

import { runSync, runTickets } from './core.mjs';

const [cmd, flag] = process.argv.slice(2);
const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!sa) {
  console.error('Falta FIREBASE_SERVICE_ACCOUNT');
  process.exit(1);
}
initializeApp({ credential: cert(JSON.parse(sa)) });
const db = getFirestore();

try {
  if (cmd === 'sync') {
    await runSync(db, { footballDataToken: process.env.FOOTBALL_DATA_TOKEN });
  } else if (cmd === 'tickets') {
    await runTickets(db, getMessaging(), { provider: 'github', force: flag === '--force' });
  } else {
    console.error('Comando desconhecido. Use: sync | tickets');
    process.exit(1);
  }
} catch (e) {
  console.error(e);
  await db.doc('config/app').set({ lastError: String(e.message ?? e).slice(0, 300) }, { merge: true });
  process.exit(1);
}
