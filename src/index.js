import { validateConfig } from './config.js';
import { startWhatsAppBot } from './whatsapp.js';

try {
  validateConfig();
  await startWhatsAppBot();
} catch (error) {
  console.error('\n❌ Erro ao iniciar o bot:', error.message);
  console.error('👉 Verifique seu arquivo .env (copie de .env.example se ainda não criou).\n');
  process.exit(1);
}
