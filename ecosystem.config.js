// PM2 process file for the Telegram payment bot.
//
// First deploy on the VPS:
//   git clone https://github.com/keoze2026/invoicegbot.git && cd invoicegbot
//   cp .env.example .env   (then fill in the values)
//   npm ci && npm run build
//   pm2 start ecosystem.config.js
//   pm2 save
//
// After a code change: pushing to main deploys automatically within about a minute
// (cron on the VPS -> /usr/local/bin/invoicegbot-auto-deploy.sh -> deploy.sh).
// To deploy by hand on the VPS:
//   git pull && bash deploy.sh
//
// After editing this file:
//   pm2 delete invoice_Gbot && pm2 start ecosystem.config.js && pm2 save

module.exports = {
  apps: [
    {
      name: 'invoice_Gbot',
      script: 'dist/index.js',
      // dotenv reads .env from the working directory, so pin it to the project root.
      cwd: __dirname,

      // The bot uses Telegram long polling: only ONE process may poll a token at a
      // time, otherwise Telegram returns 409 Conflict. Never switch to cluster mode.
      exec_mode: 'fork',
      instances: 1,

      // The bot writes order-counter.json into the project root, so file watching
      // would restart it after every invoice. Keep this off.
      watch: false,

      autorestart: true,
      // Back off between crash restarts (100ms, 150ms, ... capped at 15s) so a network
      // outage or bad token doesn't cause a tight restart loop.
      exp_backoff_restart_delay: 100,
      // The bot normally uses well under 100 MB; restart if something leaks.
      max_memory_restart: '200M',
      // Time for bot.stop() to finish after SIGINT before PM2 force-kills the process.
      kill_timeout: 10000,

      // No `time: true`: the bot timestamps its own lines. They appear in `pm2 logs`
      // (~/.pm2/logs/invoice_Gbot-*.log) and in dated files under ./logs/.

      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
