# Deploying to a Linux VPS (Ubuntu 24.04)

> This guide and its scripts are prepared for deployment. They have not been run on a
> real server yet, and no hosting provider has been chosen. The steps work with any
> provider that offers an Ubuntu 24.04 virtual machine with a public IP address.

Stack: MongoDB, NATS, Rocket.Chat 8.9.0, `rc-setup`, the bridge and Caddy (automatic HTTPS).
The configuration is in [`docker-compose.yml`](../docker-compose.yml); Caddy's profile is `proxy`.

In this guide, `<host>` is the VPS domain name, and `<user>` and `<key>` are the SSH user and key.
`powershell` blocks run on your own computer; `bash` blocks run on the VPS.

## 0. Requirements

- A VPS running Ubuntu 24.04 with 2 vCPUs and 4 GB RAM; a DNS record for `<host>` pointing at its
  public IP. `deploy/bootstrap.sh` uses `apt` and Docker's Ubuntu repository, so other
  distributions need their own setup.
- If the provider has its own firewall (a security group or similar), open ports 22, 80 and 443
  there as well; `ufw` on the machine does not replace it.

## 1. Create the server `.env` (on your computer)

```powershell
node deploy/make-server-env.js <host>
```

The result is `data/server.env` (not committed). The Telegram, Facebook and AI tokens are kept
from your local `.env`; the admin password, agent password, `ROCKETCHAT_WEBHOOK_SECRET`,
`TELEGRAM_WEBHOOK_SECRET` and `ADMIN_API_KEY` are newly generated. Running the script again keeps the secrets it generated.
**Keep this file**: it is where you look up the passwords to sign in.

| Rocket.Chat account | Username | Password in `data/server.env` |
|---|---|---|
| Admin | `admin` | `RC_ADMIN_PASSWORD` |
| Agent (shared by the bridge) | `support.agent` | `ROCKETCHAT_AGENT_PASSWORD` |

## 2. Put the code on the server

```bash
sudo mkdir -p /opt/rc-bridge && sudo chown "$USER": /opt/rc-bridge
git clone --branch main https://github.com/anhtuan74k5/rc-omnichannel-bridge /opt/rc-bridge
```

```powershell
scp -i <key> data/server.env <user>@<host>:/opt/rc-bridge/.env
```

```powershell
scp -i <key> deploy/bootstrap.sh deploy/README-deploy.md <user>@<host>:/opt/rc-bridge/deploy/
```

(The second `scp` is only needed if your local copies of these files differ from the branch you cloned.)

## 3. Prepare the machine and start

```bash
chmod 600 /opt/rc-bridge/.env
sudo bash /opt/rc-bridge/deploy/bootstrap.sh
exit   # sign in again to use docker without sudo
```

`bootstrap.sh` installs Docker, a 2 GB swap file, unattended security upgrades, the firewall
(22, 80, 443) and the daily backup.

**Before starting the bridge on the server, stop the bridge on your computer** (`Ctrl+C` in the
`npm run dev` window). A Telegram bot can have only one receiver; two pollers fail with `409 Conflict`.

```bash
cd /opt/rc-bridge
docker compose --profile proxy up -d --build
docker compose ps -a                          # bridge "healthy", rc-setup "Exited (0)"
curl -s http://127.0.0.1:3001/health          # only reachable from inside the server
docker compose logs -f bridge
```

Rocket.Chat takes a few minutes on the first start. After that, `https://<host>` must open with a valid certificate.

## 4. Connect the platforms

- **Telegram:** keep `TELEGRAM_POLLING=true` (already set); nothing else to do.
  Polling needs no public URL or webhook secret, so it has fewer moving parts on a server.
- **Messenger:** in Meta for Developers → Messenger → Webhooks, set the Callback URL to
  `https://<host>/webhook/facebook` and the Verify token to `FB_VERIFY_TOKEN`. Check that the
  Page is still subscribed to the `messages` field.
- **Omnichannel webhook:** `rc-setup` sets the URL `http://bridge:3001/webhook/rocketchat` and its
  secret. Check it under Omnichannel → Webhooks (or Administration → Settings → Omnichannel → CRM Integration); no manual entry is needed if it is correct.
- **Agent:** sign in to `https://<host>` with the agent account and set the status to online and
  **Available**. With no agent online, Rocket.Chat refuses to open new rooms.

## Updating

```bash
cd /opt/rc-bridge
sudo rc-bridge-backup
git rev-parse --short HEAD                    # note it down for a rollback
docker tag rc-omnichannel-bridge:local rc-omnichannel-bridge:prev
git pull --ff-only
docker compose --profile proxy up -d --build
```

If `git pull` says untracked files would be overwritten (the files copied with `scp` in step 2),
delete those copies and pull again.

To change the configuration, edit `.env` (or `data/server.env`, then `scp` it again) and run
`docker compose --profile proxy up -d`. After changing `deploy/Caddyfile`, also run
`docker compose --profile proxy restart caddy`.

## Backups

Automatic at 03:00 Vietnam time when the server clock is UTC (cron, `/etc/cron.d/rc-bridge-backup`). The 7 newest backups are
kept in `/opt/rc-bridge/backups`; the log is `/var/log/rc-bridge-backup.log`. The bridge stops for a
few seconds during a backup.

```bash
sudo rc-bridge-backup                         # back up now
ls -lh /opt/rc-bridge/backups
```

Each backup is two files: `mongo-<time>.archive.gz` (Rocket.Chat, including uploaded files) and
`bridge-data-<time>.tar.gz` (mapping, Telegram offset, documents). The backups sit on the same disk
as the server, so download them now and then (and keep them private: they contain customer messages):

```powershell
scp -i <key> "<user>@<host>:/opt/rc-bridge/backups/*" data/
```

`.env` is not in the backup; the original is `data/server.env` on your computer.

## Restoring

This overwrites the current data. Pick two files with the same time.

```bash
cd /opt/rc-bridge
docker compose stop bridge rocketchat
docker compose exec -T mongodb mongorestore --archive --gzip --drop < backups/mongo-<time>.archive.gz
docker compose run --rm --no-deps -T --user root --entrypoint sh bridge -c \
  'find /app/data -mindepth 1 -delete && tar -xzf - -C /app && chown -R node:node /app/data' \
  < backups/bridge-data-<time>.tar.gz
docker compose --profile proxy up -d
```

## Rollback

**A broken update** (right after updating, reuse the previous image):

```bash
cd /opt/rc-bridge
docker tag rc-omnichannel-bridge:prev rc-omnichannel-bridge:local
git checkout <old-commit>
docker compose --profile proxy up -d --no-build --force-recreate bridge
```

To return to the branch afterwards: `git checkout main`. If the data is damaged too, also follow Restoring.

**If the server is down, run on your own computer instead** (fallback for a demo):

1. On the VPS: `docker compose stop bridge` (required, so Telegram has only one receiver).
2. On your computer: start Rocket.Chat with Docker, run the bridge with `npm run dev`, and start ngrok with a fixed domain.
   Set `FB_APP_SECRET` (and `TELEGRAM_WEBHOOK_SECRET` if Telegram uses a webhook) before the tunnel is public.
3. In the Meta dashboard, set the Callback URL back to `https://<ngrok-domain>/webhook/facebook`.

## Stopping

`docker compose --profile proxy down` keeps the data. **Do not use `down -v`** (it deletes all data).
