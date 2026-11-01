// pm2 config for a Hostinger VPS (or any Linux server):
//   npm ci --omit=dev && pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
// ONE instance only — WhatsApp (Baileys) sessions live in memory; two instances
// on the same MongoDB would fight over the same WhatsApp logins.
module.exports = {
  apps: [{
    name: 'mshwari-whatsapp',
    script: 'dist-server/server.js',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_memory_restart: '900M',
    kill_timeout: 15000,
    env: { NODE_ENV: 'production' },
  }],
};
