<div align="center">

<img src="public/nitrobase.svg" alt="Nitrobase" width="420" />

# Nitrobase

**Your own platform-as-a-service, on your own servers.**

Connect a VPS over SSH, let Nitrobase set up Docker and Traefik, and deploy Supabase, Appwrite, PocketBase,<br/>
databases or your own Git repository in a few clicks, with HTTPS, backups, monitoring and updates built in.

[Website](https://nitrobase.app) ·
[Install](#install) ·
[Features](#features) ·
[Templates](#app-templates) ·
[Development](#development) ·
[License](#license)

![Status](https://img.shields.io/badge/status-stable-green)
![License](https://img.shields.io/badge/license-FSL--1.1--ALv2-blue)
![Stack](https://img.shields.io/badge/TanStack%20Start-React%2019-informational)
![Runtime](https://img.shields.io/badge/runtime-Bun-black)

</div>

---

## Why Nitrobase

Hosted backends are convenient until the bill, the region or the data policy stops fitting. Nitrobase gives you the same "click to deploy" experience on machines you control:

- **Bring any VPS.** Add a server with an SSH key, or use the machine Nitrobase runs on. Bootstrap shows exactly what it will change before it touches anything.
- **Backends, not only containers.** First-class templates for Supabase, Appwrite and PocketBase, with their secrets generated, their admin logins shown, and their data backed up the way each app needs.
- **Safe by default.** Every compose file, template or your own, goes through the same policy: no host mounts outside the app folder, no privileged containers, no reserved labels or networks.
- **Operations included.** Backups to S3/R2/B2 with verified restores, monitoring and alerts, one-click updates with automatic rollback, moving an app to another server, a web terminal and database consoles.

## Features

| | |
|---|---|
| **Servers** | SSH or local host, guided bootstrap (Docker, Traefik v3, firewall checks), ownership markers so two panels never fight over one server, Cloudflare Tunnel support |
| **Apps** | Marketplace templates, custom `docker-compose.yml`, Git repositories (Dockerfile, Railpack or static) redeployed on push, per-app env editor with secret masking, resource limits, scheduled tasks |
| **Domains** | Free `*.sslip.io` domain with HTTPS on deploy, your own domains with Let's Encrypt, DNS checks, routing through Cloudflare Tunnel |
| **Databases** | PostgreSQL, MySQL, MariaDB, MongoDB and Valkey with a web console, connection strings and links to your apps |
| **Backups** | App backups (database dumps taken after writers stop, plus volumes) to S3, R2, B2 or a server folder, optionally copied to a second destination; schedules, retention (count, age, daily/weekly/monthly), append-only destinations, restore drills, restore in place or as a new app; an encrypted self-backup of the panel |
| **Monitoring** | Server and container metrics, health, restart loops, OOM kills, stopped services, disk and memory alerts, notifications by email, Slack, Discord, Telegram or webhook |
| **Updates** | Update checks for templates, database images and Git branches; backup-first updates with automatic rollback; maintenance windows; in-panel upgrade of Nitrobase itself |
| **Teams** | Teams with owner, admin, developer and viewer roles, invites, two-factor authentication, audit log, personal and team API tokens with a REST API and OpenAPI document |
| **Languages** | English and Vietnamese (Lingui); new languages are a catalog away |

## App templates

| Template | What you get |
|---|---|
| **Supabase** | Postgres platform: database, auth, REST and realtime APIs, storage, edge functions and Studio. Can import a hosted Supabase project. |
| **Appwrite** | Auth, databases, storage, messaging and realtime, with the Appwrite console. |
| **PocketBase** | A one-file backend: realtime database, auth, file storage and admin dashboard. |
| **Database** | A standalone PostgreSQL, MySQL, MariaDB, Valkey or MongoDB server. |
| **n8n** | Workflow automation with 400+ integrations, code steps and AI agents. |
| **Plausible** | Privacy-first web analytics on ClickHouse and Postgres. |
| **Umami** | Cookie-free web analytics. |
| **RustFS** | S3-compatible object storage with a web console. |
| **From Git repository** | Your own code from a branch, built with a Dockerfile, Railpack or as a static site. |
| **Custom compose** | Paste any `docker-compose.yml`; it goes through the same safety rules as every template. |

Templates are plain folders (`template.toml` + `docker-compose.yml`) under [`templates/`](templates/README.md), so adding one needs no code change.

## Install

Releases are published on [GitHub](https://github.com/AydenGroup/nitrobase/releases), with multi-arch images (amd64 and arm64) at `ghcr.io/aydengroup/nitrobase` and the installer image at `ghcr.io/aydengroup/nitrobase-installer`. Every method below produces the same layout: a `.env` and a compose file in one folder, with the compose project `nitrobase` and the container `nitrobase_app`, so the in-panel upgrade works the same way for each.

### Requirements

The panel and its Postgres use about **300 MB of RAM and 1 GB of disk**. The rest is for the apps you deploy: a Supabase stack alone takes 1–1.5 GB of RAM. So:

- **RAM:** 2 GB recommended. Below that the installer warns and goes on.
- **Disk:** 5 GB free recommended. Below 5 GB the installer warns; below 2 GB it stops.
- `--skip-resource-check` skips both checks, for a test machine where you know what fits.
- **One install per machine:** the containers (`nitrobase_app`, `nitrobase_postgres`) and the volumes (`nitrobase_postgres_data`, `nitrobase_data`) have fixed names. The installer refuses to start a second install in another folder, and refuses new secrets over the database volume of an earlier install (its `.env` holds the only password that opens it).

On a small VPS, add swap so a memory peak slows things down instead of killing a container:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### With Docker (any OS with Docker)

On any machine with [Docker](https://docs.docker.com/get-docker/) (amd64 or arm64; see [requirements](#requirements)), one command installs Nitrobase:

```bash
docker run --rm -it \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /opt/nitrobase:/opt/nitrobase \
  ghcr.io/aydengroup/nitrobase-installer:latest
```

The image runs the [install script](#with-the-install-script-ubuntu-or-debian-vps) below, through your Docker instead of the host's package manager. It skips the OS check and the Docker install, writes the same `/opt/nitrobase/.env` with generated secrets and a one-time setup token, starts Nitrobase, waits until it is healthy, and prints the panel URL, the setup token and the reminder to **back up the secrets**. Any [installer option](#installer-options) can follow the image name.

The two mounts:

- `-v /var/run/docker.sock:/var/run/docker.sock` lets the installer drive your Docker. Without it, the installer stops with an error that names this flag.
- `-v /opt/nitrobase:/opt/nitrobase` is the install folder. It **must be the same path on both sides**: Docker resolves the compose project folder on the host, and the in-panel upgrade mounts that folder again later. The installer checks this and prints the exact `-v` to use if it is missing or different. For another folder, change both sides and pass `--dir`: `-v /srv/nitrobase:/srv/nitrobase ... --dir /srv/nitrobase`.

**Version.** The commands here use `:latest`, which installs the latest stable release. `:beta` installs the newest pre-release, to try upcoming versions. `ghcr.io/aydengroup/nitrobase-installer:<version>` (for example `:0.4.0`) installs exactly that release. `--version <v>` overrides the image's version. On an existing install, the version already installed is kept unless you pass `--version`, so an older installer image never downgrades it.

**Docker Hub.** Both images are also published on Docker Hub as [`jimmyphong/nitrobase`](https://hub.docker.com/r/jimmyphong/nitrobase) and [`jimmyphong/nitrobase-installer`](https://hub.docker.com/r/jimmyphong/nitrobase-installer), with the same tags: `jimmyphong/nitrobase-installer:latest` works in the commands above. GHCR stays the default source, which the installer and the in-panel upgrade use (Docker Hub limits anonymous pulls).

**Upgrade and uninstall** use the same image and mounts:

```bash
docker run --rm -it -v /var/run/docker.sock:/var/run/docker.sock -v /opt/nitrobase:/opt/nitrobase \
  ghcr.io/aydengroup/nitrobase-installer:latest --version <v>        # upgrade (or Settings → Instance)
docker run --rm -it -v /var/run/docker.sock:/var/run/docker.sock -v /opt/nitrobase:/opt/nitrobase \
  ghcr.io/aydengroup/nitrobase-installer:latest --uninstall          # stop; data and .env stay
docker run --rm -it -v /var/run/docker.sock:/var/run/docker.sock -v /opt/nitrobase:/opt/nitrobase \
  ghcr.io/aydengroup/nitrobase-installer:latest --uninstall --purge  # also delete the data
```

`--purge` empties the install folder. The empty folder itself stays on the host, because it is the mount point (`rmdir /opt/nitrobase` removes it).

**`-it` or not.** With `-it` the installer can ask questions: `--purge` asks you to type `purge <dir>`. Without a terminal (CI, scripts), drop `-it`. Nothing else asks, so `--yes` is implied, and `--purge` needs `-e NITROBASE_PURGE_CONFIRM="purge /opt/nitrobase"` instead.

**Ports.** A container cannot see the host's sockets, so the installer only checks the ports that other containers publish. If another program on the host uses port 3000, `docker compose up` fails and the installer tells you to pick another port with `--panel-bind 0.0.0.0:<port>`. The installer cannot know the host's address, so it prints `http://<server-ip>:3000`: use your server's address, or `http://localhost:3000` on the machine itself.

**Docker Desktop (macOS, Windows).** The panel's *Localhost* server is Docker's Linux VM, not your computer: apps deployed to it run inside that VM. Docker Desktop only mounts folders it shares, and `/opt` is not one of them on macOS. Install under your home folder instead, which is shared by default:

```bash
docker run --rm -it \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$HOME/nitrobase:$HOME/nitrobase" \
  ghcr.io/aydengroup/nitrobase-installer:latest --dir "$HOME/nitrobase"
```

The path may only contain letters, digits, `.`, `_`, `-` and `/`. Then open `http://localhost:3000`. On Windows, run the command from a WSL 2 shell.

### With the install script (Ubuntu or Debian VPS)

On a fresh **Ubuntu or Debian** VPS (amd64 or arm64; see [requirements](#requirements)):

```bash
curl -fsSL https://nitrobase.app/install.sh | sudo bash
```

If nitrobase.app is unreachable, use the copy in the repository: `curl -fsSL https://raw.githubusercontent.com/AydenGroup/nitrobase/main/scripts/install.sh | sudo bash`. Each release also attaches the installer of its own version (`https://github.com/AydenGroup/nitrobase/releases/download/v<version>/install.sh`). A running Nitrobase also serves the installer of its own version at `https://<panel>/api/install.sh`.

The installer is idempotent. It:

1. checks the OS, CPU, RAM, disk and ports, and installs Docker from Docker's apt repository if it is missing (it asks first; `--yes` skips the question);
2. creates `/opt/nitrobase` with a `0600` `.env` holding generated secrets, and reminds you to **back them up off the server**;
3. generates a one-time **setup token**, so nobody who reaches the fresh panel before you can claim it;
4. downloads the release's `docker-compose.prod.yml`, starts it, waits until the panel is healthy and prints the next steps.

Without `--version` it installs the latest release. Until the first stable release exists, it installs the newest pre-release. When it installs a pre-release and `.env` has no `RELEASE_CHANNEL`, it sets `RELEASE_CHANNEL=prerelease` so the panel offers the next pre-releases. A later stable install removes that setting again, but only if the installer wrote it; a channel you set yourself is kept. A re-run keeps the `--repo`, `--image`, `--api-url` and `--panel-bind` of the existing install (`RELEASE_REPO`, `NITROBASE_IMAGE`, `RELEASE_API_URL` and `PANEL_BIND` in `.env`).

<details id="installer-options">
<summary>Installer options</summary>

| Option | Meaning |
|---|---|
| `--version <v>` | Release to install (default: latest). Re-run with another version to change it. |
| `--dir <path>` | Install folder (default `/opt/nitrobase`). |
| `--panel-bind <addr:port>` | Where the panel listens (default `0.0.0.0:3000`). |
| `--domain <host>` | Serve the panel on a domain with Let's Encrypt; binds it to `127.0.0.1:3000` and sets `APP_URL` and `TRUST_PROXY`. |
| `--image <name>`, `--compose-url <url>` | Use another image or compose file. |
| `--repo <owner/name>` | Install the releases of a fork (default `AydenGroup/nitrobase`; image `ghcr.io/<owner/name>`). For Gitea or Forgejo, add `--api-url https://<host>/api/v1 --raw-url https://<host>/<owner>/<name>/raw/tag`. |
| `--skip-resource-check` | Install below the RAM and disk minimums (see [requirements](#requirements)). |
| `--uninstall` | Stop Nitrobase, keep data and `.env`. |
| `--uninstall --purge` | Also delete the data (asks you to type `purge <dir>`). |
| `--print-config`, `--help` | Show the resolved settings or the help. |

</details>

### By hand with Docker Compose

In an empty folder, with [Docker](https://docs.docker.com/get-docker/) and Docker Compose v2. Pick `VERSION` from the [releases](https://github.com/AydenGroup/nitrobase/releases); the compose file and `.env` must come from the same release.

```bash
mkdir nitrobase && cd nitrobase
VERSION=0.4.0
BASE=https://github.com/AydenGroup/nitrobase/releases/download/v$VERSION
curl -fsSL -o compose.yaml "$BASE/docker-compose.prod.yml" && curl -fsSL -o .env "$BASE/env.example"
for key in ENCRYPTION_KEY SESSION_SECRET POSTGRES_PASSWORD; do sed -i.bak "s|^$key=.*|$key=$(openssl rand -hex 32)|" .env; done
sed -i.bak "s|^NITROBASE_VERSION=.*|NITROBASE_VERSION=$VERSION|" .env && rm .env.bak && chmod 600 .env
case "$VERSION" in *-*) echo "RELEASE_CHANNEL=prerelease" >> .env ;; esac  # a pre-release: offer the next ones
docker compose up -d
docker compose logs app | grep "Setup token"
```

The last command prints the one-time setup token (it can take a minute while the database migrates). Then open `http://localhost:3000`, or `http://<server-ip>:3000` on a server. Back up `.env`, especially `ENCRYPTION_KEY`, somewhere other than this machine.

On **Docker Desktop** (macOS, Windows), the panel's *Localhost* server is Docker's Linux VM, not your computer: apps deployed to it run inside that VM.

### First steps

Open `http://<server-ip>:3000`, ideally through an SSH tunnel (`ssh -L 3000:localhost:3000 root@<server-ip>`), enter the setup token and create the first account: it becomes the administrator. The install script printed the token (it is `SETUP_TOKEN` in `.env`). Without `SETUP_TOKEN`, the panel generates one and prints it to its logs until the first account exists: `docker compose logs app | grep "Setup token"`. Moving an existing Nitrobase here? Choose **Restore from a backup** instead.

The dashboard's **Getting started** checklist then walks you through:

1. **Get a server ready**: bootstrap *Localhost* or add a VPS.
2. **Deploy your first app** from the marketplace; a free `sslip.io` domain with HTTPS is set up for you.
3. **Add an off-site backup destination** (S3, R2, B2) and a schedule.
4. **Turn on notifications, two-factor authentication and a panel domain** with HTTPS (Settings → Instance).

<details>
<summary>Install from a checkout instead</summary>

```bash
git clone https://github.com/AydenGroup/nitrobase.git && cd nitrobase
cp .env.example .env
for key in ENCRYPTION_KEY SESSION_SECRET POSTGRES_PASSWORD; do
  sed -i "s|^$key=.*|$key=$(openssl rand -hex 32)|" .env
done
sed -i 's|^NITROBASE_IMAGE=.*|NITROBASE_IMAGE=nitrobase|; s|^NITROBASE_VERSION=.*|NITROBASE_VERSION=local|' .env
chmod 600 .env
docker compose -f docker-compose.prod.yml -f docker-compose.build.yml up -d --build
```

Keep `ENCRYPTION_KEY` somewhere other than this machine: backups and stored credentials cannot be read without it.

</details>

## How it works

```mermaid
flowchart LR
  you([You]) -->|HTTPS| panel[Nitrobase panel<br/>TanStack Start + Postgres]
  panel -->|SSH / local exec| s1[Server A<br/>Docker + Traefik]
  panel -->|SSH / local exec| s2[Server B<br/>Docker + Traefik]
  s1 --> a1[Supabase] & a2[PocketBase]
  s2 --> a3[Postgres] & a4[Your Git app]
  panel -->|backups| dest[(S3 / R2 / B2)]
```

- The **panel** is one container plus its PostgreSQL. It keeps the desired state (servers, apps, env, domains, schedules) and runs jobs: deploys, backups, updates, moves.
- Each **server** runs Docker and a Traefik reverse proxy. Every app is a compose project in its own folder under `/etc/nitrobase/apps`, on a shared proxy network, with labels that tie it to this panel.
- **Jobs** are logged live, hold per-server and per-app locks, and resume or roll back cleanly if the panel restarts mid-way.
- **Secrets** (SSH keys, app passwords, destination credentials) are encrypted at rest with `ENCRYPTION_KEY`.

## Operating Nitrobase

### Production checklist

- Put the panel behind HTTPS (`--domain`, or Settings → Instance) and set `APP_URL=https://…` so session cookies are `Secure`; then bind it to `127.0.0.1:3000` so plain HTTP is no longer reachable.
- Behind the panel's own Traefik route, set `TRUST_PROXY=true` so sign-in rate limits and the audit log see real client addresses (`TRUSTED_PROXY_HOPS`, default 1).
- Back up `.env`, especially `ENCRYPTION_KEY`, outside the server.
- Run **one** panel instance: jobs, locks and the scheduler live in-process.
- The panel container runs privileged with `pid: host`, so it can manage the host it runs on through `nsenter`. PostgreSQL is never published to the host.
- Any setting from `src/config/server.ts` can be set in `.env`; the panel reads it through `env_file`.

### Upgrading

**From the panel** (both install methods): Settings → Instance shows the running version and the latest release. By default it checks `AydenGroup/nitrobase`. A fork sets `RELEASE_REPO=owner/name`, and a Gitea or Forgejo host also sets `RELEASE_API_URL`. `UPDATE_CHECK_ENABLED=false` turns the check off. Pre-releases are offered only with `RELEASE_CHANNEL=prerelease`. **Upgrade** then:

1. waits until no job runs, and refuses new jobs until it ends;
2. takes a mandatory self-backup to the destination you choose;
3. pulls the new image and starts a short-lived **updater** container, which sets `NITROBASE_VERSION` in `.env` (keeping `.env.before-upgrade`) and recreates the panel;
4. waits for the new panel to be healthy, otherwise puts the previous version back.

The database is not rolled back automatically: if a new version migrated it and then failed, restore the self-backup from step 2.

**From the shell:** re-run the installer (the script or the installer image) with `--version <v>`. Or, in the install folder, download the new release's compose file, set `NITROBASE_VERSION` in `.env` and run `docker compose up -d`.

### Backups and disaster recovery

App backups and the Nitrobase self-backup live under **Data → Destinations** and **Data → Backups**. Runs missed while the panel was down are caught up at the next start.

**Verify vs. restore drill.** *Verify archive* downloads an archive and checks its sha256 and every member against `manifest.json`: it proves the file is intact, not that it restores. A **restore drill** (a backup's menu, or scheduled with the app's backup schedule) restores the backup the same way as *restore as a new app*, into a hidden throwaway copy on the app's server (or another one you pick), then compares: number of files and bytes of each volume and folder, and the database contents per engine (see *What a drill compares* below). The copy is removed afterwards, also when the drill fails or is cancelled; a sweep removes copies a restart left behind. Only the database service starts, together with the services it depends on (compose `depends_on`): the app's web, worker and cron services never run, so the app sends no email or webhook, and the app itself is never stopped, locked or changed. Jobs stored in the database itself (pg_cron, MySQL events) are restored with it and may run in the copy while the drill lasts: schedule drills off-peak. A drill locks only its copy, so the server's other jobs keep running; it runs on the app's server by default (a server-folder backup on the server that holds it), and scheduled drills run only while the app's scheduled backups are enabled. A copy that cannot be removed fails the drill (and notifies), and backups whose volumes are `external` are refused for drills and for restore as a new app. Results (`passed`, `passed with warnings`, `failed`) are kept per drill, `backup.drill_failed` notifies by default, also when a scheduled drill is refused (the app became a git app, the server is gone…). Not checked yet: whether the app boots and answers on the restored data. A drill needs free disk space for the archive and a full copy of the data (checked before it starts, `BACKUP_DRILL_SPACE_FACTOR`, `BACKUP_DRILL_HEADROOM_MB`); scheduled drills run at most once per `BACKUP_DRILL_MIN_INTERVAL_MINUTES` (default a day).

**What a drill compares.** Each check is one row of the drill's result (passed, warning, failed, or *not compared* with the reason; at most `BACKUP_DRILL_MAX_CHECKS` are stored):

- *Postgres:* the rows of every table the dump holds (its `COPY` blocks) against `count(*)` of the restored table.
- *MySQL / MariaDB:* the rows of every table, counted in the dump's extended `INSERT` statements (on one line as `mysqldump` writes them, or one row per line as MariaDB 11's `mariadb-dump` does), against `COUNT(*)` of the restored table. Strings are removed before tuples are counted (backslash escapes first, then every quoted string), so a value containing `),(` or quotes is never miscounted, and a statement that does not have the exact ``INSERT INTO `t` [(cols)] VALUES (...),(...);`` shape (`INSERT IGNORE`, `REPLACE`...) is not guessed: that table falls back to "exists and has rows". If such a statement's table cannot even be named, no table of that database claims an exact count.
- *Valkey / Redis:* the restored RDB file is read by the server's own `valkey-check-rdb` / `redis-check-rdb`; the keys it holds must be loaded across the numbered databases (`INFO keyspace`). Every key without a TTL must be there; keys with a TTL may have expired (and been reclaimed, or not yet: `INFO keyspace` still counts those) between the snapshot check and the load, so anything between "keys without a TTL" and "all keys" passes. A server whose `INFO keyspace` does not answer fails the check as unreadable, never as "0 keys".
- *MongoDB:* an `--archive` dump does not say how many documents a collection holds, so each backup counts every collection (collection metadata, `estimatedDocumentCount`: no scan of a live database) just before and just after the dump and records the counts that did not change with the backup (collections that changed while it ran are listed as *not compared*). A drill counts the restored collections exactly (`countDocuments`) and compares: one document off fails (the counts are kept only when they were the same before and after the dump, so a difference is worth looking at). Collections with a TTL index (`expireAfterSeconds`) are recorded as such; the copy's own TTL monitor deletes what expired since the backup, so for them fewer documents passes and more fails. Backups taken before this have no counts: the drill reports what it loaded, not compared.
- *SQLite:* the `sqlite` dump strategy compares the rows of every table of the dump file with the restored file (read before the service restarts, so the app's own writes while it boots cannot change them; the replaced database's `-wal`/`-shm` files are removed by the restore) and needs `PRAGMA integrity_check` to answer `ok`. Each table is counted on its own, so one that cannot be read fails alone; virtual tables (FTS, `vec0`, SpatiaLite: their module may be missing from the binary) are *not compared*. Apps that back up their SQLite files as a folder (PocketBase's `pb_data`) are already compared file by file and byte for byte; their `*.db`, `*.sqlite`, `*.sqlite3` and `*.db3` files with an SQLite header also get the integrity check in the tools image, which carries `sqlite` from tag `nitrobase-backup-tools:4`. A file is opened read-only and immutable, except one with a non-empty `-wal` (WAL mode, not checkpointed): that one is copied with its `-wal` and `-shm` to a temp folder and read there with the WAL. With a `BACKUP_TOOLS_IMAGE` pinned to an older tag (no `sqlite3`), or a container without its `sqlite3`, these checks are *not compared* with that reason: a drill never fails for it.

**Drills by default.** A new backup schedule starts with a weekly restore drill (04:00 or 05:00 in the scheduler's time zone, on a weekday derived from the app, so many apps do not drill at once) when a drill of the app would be accepted for you: you hold `backup.drill` (and the database permissions a database app's drills need), and the app is one a drill can restore (not a git app, no `external` volumes...). Otherwise the form starts without drills and says why. Existing schedules are never changed. A backup that passed a drill shows **restore-tested** in the backups list (with the date; the list's API field is `drillPassed`), and the app's restore drill card shows the last passed drill. `backup.drill_stale` (on by default) is sent once a day per app, deduplicated like `backup.stale`, when the app's enabled schedule has drills but none passed in `BACKUP_DRILL_STALE_DAYS` (default 14), counted from when drills were turned on. Apps without a drill schedule are not alerted: they opted out (or predate drills by default), and their drill card says there is no passed drill yet.

**Upload verification.** After every upload (the backup, its copy to the secondary destination, and the self-backup) one `rclone lsjson --stat` of the exact object must show the staged archive's size and, where the destination keeps a hash rclone reads without downloading, the same hash: MD5 on S3 and R2 (the ETag of a single-part upload, or the `md5chksum` metadata rclone stores for multipart uploads; a multipart ETag is never taken for an MD5), SHA-1 on B2; server folders compare the size (rclone already checksums local copies, and hashing the file again would read the whole archive). The archive is never downloaded for this; the recorded sha256 stays what restores check. A mismatch (other size, other hash, object missing) fails the backup or the copy (*The uploaded object does not match the archive*) and deletes the bad object, except on an append-only destination, where it is kept and logged. A listing that fails (network, throttling, a key that may write but not read) does not fail a backup that was uploaded: it is stored with an *upload not checked* warning and `backup.upload_unverified` is sent (on by default).

**Encrypted app archives.** New app backups are encrypted before they leave the server (`BACKUP_ENCRYPTION=true`, the default): the packed `.tar.zst` is streamed through `openssl enc -aes-256-cbc -pbkdf2 -md sha256 -iter 100000 -salt` with the instance's current **backup key** (256 random bits, generated when the panel starts) and stored as `<app>/<date>-<id>.tar.zst.enc`; the plain archive is never written to disk. Keys live in an append-only **keyring** in the panel database, each encrypted with `ENCRYPTION_KEY` (so the next self-backup carries a new key, and a key rotation re-encrypts them all); entries are never overwritten or deleted, the current key is created once (under a database lock, so concurrent starts agree), and an unreadable entry is skipped and logged by its setting name only. If the current-key pointer names a key the keyring lacks (a hand-edited or partly restored database), backups are refused before anything stops until that key's kit is imported; if the key is lost for good, deleting the `backup.archiveKeys.current` setting lets a new one be created. A key reaches the throwaway tools container on its stdin: never on a command line or in a log. Verify, restore (in place or as a new app), restore drills and downloads work with encrypted and older plaintext archives alike: the backup row records the scheme and the key id, and an archive made with a key this instance's keyring does not hold fails with a clear error instead of being marked corrupt. Such a key (say, from an instance rebuilt without its self-backup) can be added back with **Backups → Backup encryption → Import a key from a recovery kit** (instance administrators, audited): the key id is derived from the key, and an imported key only decrypts, it never becomes the current one. Before every encrypted backup or decryption the tools image is checked for `openssl`; an image without it (an old custom `BACKUP_TOOLS_IMAGE`) fails with a message to set `BACKUP_TOOLS_IMAGE` to a current tag, and any other failure of the tools container is reported as such, with its output. CBC has no MAC: integrity is the sha256 of the stored (encrypted) file kept in the panel database, plus the member hashes of `manifest.json`. A download is the archive as stored (encrypted). To read one without Nitrobase, an instance administrator opens **Backups → Backup encryption → Reveal recovery kit…** (refused if the audit row cannot be written; until it has been revealed once the page shows a notice) and keeps the key somewhere else; then, in bash or zsh (OpenSSL 1.1.1 or later, or LibreSSL 3: macOS's `/usr/bin/openssl`, LibreSSL 3.3.6, was checked to decrypt these archives; on macOS use `shasum -a 256` in place of `sha256sum`):

```bash
sha256sum backup.tar.zst.enc                    # or shasum -a 256; compare with the checksum in Backups
read -rs NITROBASE_BACKUP_KEY && export NITROBASE_BACKUP_KEY   # paste the key
openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 -iter 100000 \
  -pass env:NITROBASE_BACKUP_KEY -in backup.tar.zst.enc -out backup.tar.zst
mkdir -p restored && zstd -dc backup.tar.zst | tar -xf - -C restored
```

`restored/` then holds `manifest.json`, the database dump under `db/`, one tar per volume (`volumes/<n>.tar`) and app folder (`files/<n>.tar`), and `env.enc` (encrypted with `ENCRYPTION_KEY`, like before).

**Disk space and silent bad backups.** Before a backup hooks or stops anything, it checks the free space of the staging folder's filesystem: members are written uncompressed and then packed, so it needs about `BACKUP_SPACE_FACTOR` (default 2.2) × the data, plus `BACKUP_HEADROOM_MB` (default 1024). The data is the previous backup's member sizes, or for an app's first backup (or when its last successful backup is older than `BACKUP_SPACE_REMEASURE_DAYS`, default 7: then the larger of the two) the size of its folders and volumes (and of its database's data, as an upper bound of the dump), measured with `du` as root in a read-only tools container, existence tests included; a failed measurement, or a path that cannot be examined, fails the backup before anything stops rather than undercounting. Too little space fails the backup with *not enough free disk space* (and `backup.failed`) while the app keeps running. The check runs again before packing with the real sizes; failing there (*not enough free disk space … to pack this backup*) happens after the hooks and stops, and the services the backup stopped are started again. After a successful backup, each part (database dump, each volume and folder) is compared with its median size over the app's last `BACKUP_SIZE_HISTORY` (default 5) backups: one below `BACKUP_SHRINK_RATIO` (default 0.5) of it, by more than `BACKUP_SHRINK_FLOOR_MB` (default 1), or a part every previous backup had and this one lacks, keeps the backup successful but marks it *smaller than usual* with the reasons, and notifies (`backup.size_anomaly`, on by default).

**Retention.** A schedule's retention judges each destination on its own and keeps a backup when *any* rule keeps it: the newest `Keep the last` backups, those younger than `Keep for` days, and the long-term (GFS) rules **Daily / Weekly / Monthly** N: the newest backup of each of the last N UTC days, ISO weeks (Monday to Sunday, UTC) or UTC months that have a backup (an empty week does not use up a slot). On top of the rules, the newest successful backup, the newest one whose restore drill passed and the newest verified one are always kept. Without any rule nothing is deleted. Failed and corrupt rows never count. The Backups table shows why each backup is kept (hover its date). A delete that fails removes the record only when listing the archive's folder succeeds and the file is not in it (it was already removed by hand or by the bucket); any other failure (DNS, permissions, a listing that fails) keeps the record and logs a warning. Server-folder archives are deleted on the server that made them (an app that moved to another server), and kept with a warning while that server is gone or not ready.

**Secondary destination (3-2-1).** A schedule can name a second destination: after each successful backup to the primary one (scheduled runs, and manual runs to the schedule's primary destination while the schedule is enabled and includes manual backups in its retention; the self-backup's scheduled runs too), the same staged archive, already encrypted, is uploaded there under its own name (`<name>-copy-<id>.tar.zst.enc`, so two destinations that reach the same bucket can never delete each other's objects). A secondary that may hold the same objects as the primary is refused, when the schedule is saved and when either destination is edited: the same driver and endpoint (scheme and default ports ignored) with the same bucket, or one prefix inside the other, and any two server folders (both are on the backing-up server's disk). Aliases it cannot recognise (a CNAME or an IP for the endpoint's host, virtual-host vs path style URLs) count as different storage: choose a secondary with another provider or account. The upload runs after the app's services are started again; backups taken before another operation (*back up first*, moving an app) are not copied, so the operation is not delayed by a second upload. The copy is recorded as its own backup row marked *copy*, with the primary's checksum, encryption and key, so verify, restore (in place or as a new app) and restore drills work from the copy alone, also after the primary is lost. A failed copy never fails the backup: the copy row is failed with the reason, the job log gets a warning and `backup.copy_failed` notifies (on by default). After each successful copy, retention runs on the secondary with the schedule's rules, judging only this schedule's copies there (never other backups stored on that destination); on the primary it never touches copies. Copies left on a former secondary (after the schedule's secondary changed or was removed) are no longer judged by any retention: they stay listed, and are removed by hand (delete them in the Backups table). A retention failure is a job warning, never a failure of the backup or copy just stored. Copies are left out of the size-anomaly history and the disk-space estimate. The staged archive is hard-linked for the upload (as root in a tools container: no extra disk); when a hard link is impossible it is copied, after a free-space check sized to the archive (too little space fails only the copy). A server-folder secondary lives on the server that made the backup, like a server-folder primary.

**Append-only destinations (ransomware resistance).** A destination marked **Append-only** is never deleted from by Nitrobase: retention marks backups past it *expired* (they stay listed, and may still restore until the bucket removes them), and deleting a backup there removes only its record. Pruning is left to the bucket. Turning append-only off (confirmed, audited) lets retention delete there again, including the backups it had only marked expired. Two parts make it hold against someone who gets into the panel or the server:

- **A key that cannot delete.** *Test* writes, reads back and deletes a probe object and reports whether the key could delete it (the probe is always removed when it can). On an append-only destination a key that can delete is a warning; elsewhere it is information (a key that cannot delete makes retention log a warning per backup instead of pruning). Restores, verify and drills need read access (get and list) besides write. With a write-only key, each *Test* leaves its small probe object (`.nitrobase-probe-…`) in the bucket, for the lifecycle rules to remove.
  - *S3 and MinIO:* an IAM / bucket policy allowing `s3:PutObject`, `s3:GetObject` and `s3:ListBucket` on the bucket (and prefix), without `s3:DeleteObject`. On a versioned or Object Lock bucket a delete may only add a delete marker (the data stays as a noncurrent version); the probe still reports it as *can delete*.
  - *Backblaze B2:* an application key restricted to the bucket with `listFiles`, `readFiles` and `writeFiles` but not `deleteFiles`. rclone *hides* files on B2 rather than deleting them, which needs only `writeFiles`, so the probe reports *can delete*: rely on Object Lock there.
  - *Cloudflare R2:* API tokens with write access can also delete; use R2's bucket lock rules instead.
- **Object Lock or lifecycle rules on the bucket.** Object Lock (S3, MinIO, B2; R2 bucket locks) keeps every stored version from being deleted or overwritten before its retention date, whatever the key: set a default retention a little longer than your longest Nitrobase retention. A lifecycle rule (expire objects N days after creation, and noncurrent versions on a versioned bucket) then does the pruning that Nitrobase no longer does. Object Lock usually has to be chosen when the bucket is created and needs versioning; check your provider's documentation for the exact steps.

The **self-backup** is a `pg_dump` of the panel database plus a manifest, as a gzipped tar encrypted with `ENCRYPTION_KEY`. To recover on a new machine:

- **From the panel (recommended):** install a fresh Nitrobase, choose **Restore from a backup** on the first page, enter the setup token, upload the `nitrobase/<date>-<id>.tar.gz.enc` file, its sha256 (shown in Data → Backups) and the old `ENCRYPTION_KEY`. Nitrobase verifies, decrypts and loads it as an unprivileged role, runs this version's migrations and re-encrypts secrets for the new key. The restored panel starts **paused** until you confirm it should take over.
- **By hand:**

  ```bash
  sha256sum backup.tar.gz.enc                     # compare with the checksum in Data → Backups
  export ENCRYPTION_KEY='<the old key>'
  openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 -iter 200000 \
    -pass env:ENCRYPTION_KEY -in backup.tar.gz.enc | tar -xzf -
  docker compose -f docker-compose.prod.yml up -d postgres
  docker compose -f docker-compose.prod.yml exec -T postgres \
    psql -U nitrobase -d nitrobase < nitrobase-backup/nitrobase.sql
  docker compose -f docker-compose.prod.yml up -d
  ```

  Start the fresh install with the **same** `ENCRYPTION_KEY` and `SESSION_SECRET`.

**Split-brain guard.** The database stores an instance id and each panel keeps a marker on its data volume. A database restored on another machine does not match, so that panel boots paused: no jobs, schedules or monitoring, until an administrator chooses **"This database was moved — resume here"**. Stop the old installation for good first.

<details>
<summary>Rotating <code>ENCRYPTION_KEY</code></summary>

Stop the panel and run the rotation script with `OLD_ENCRYPTION_KEY` set to the current key and `ENCRYPTION_KEY` to the new one:

```bash
docker compose -f docker-compose.prod.yml stop app
docker compose -f docker-compose.prod.yml run --rm \
  -e OLD_ENCRYPTION_KEY='<current key>' -e ENCRYPTION_KEY='<new key>' \
  app bun scripts/rotate-encryption-key.ts
```

Then put the new key in `.env` and start the panel again.

App backups made before the rotation keep their `env.enc` encrypted with the old key, and so does the self-backup. The backup keyring itself is re-encrypted by the rotation, so encrypted archives stay readable. Put the old key in `ENCRYPTION_KEY_PREVIOUS` (comma separated, newest first) until those backups have aged out. To decrypt an older self-backup by hand, pass the old key to `openssl`.

</details>

### App updates

Apps with versioned sources are checked on `APP_UPDATE_CHECK_CRON`, and **Update available** shows in the lists, the sidebar and the dashboard. **Update** backs up first, deploys the new version and, if the deploy or health check fails, rolls back: by redeploying the previous version, or by restoring the backup when the template says the upgrade migrates data irreversibly. Each app can also auto-apply patch or minor releases inside a maintenance window (`APP_AUTO_UPDATE_CRON`).

### Moving an app

**App → Settings → Move to another server** backs the app up, restores it with the same id, data and env on the target, checks its health there and only then removes it from the source. Any failure removes the copy and restarts the app on the source. Free `sslip.io` domains follow automatically; for your own domains the job log lists the DNS records to change.

### Cloudflare Tunnel

A server can publish its apps through a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) instead of open ports. Nitrobase only needs the connector token and never calls the Cloudflare API:

1. Create a tunnel in Zero Trust → Networks → Tunnels and copy its token.
2. In Nitrobase, Server → Settings → Cloudflare Tunnel: paste the token, enable it, and optionally choose **Tunnel only** so ports 80/443 can stay closed.
3. For each domain, add a public hostname with service `http://nitrobase-traefik:8081` and mark the domain *Via Cloudflare Tunnel*.

Tunnel routes live on a private Traefik entrypoint that only cloudflared can reach, so nobody can bypass Cloudflare Access through the server's public IP.

### Importing from Supabase cloud

**Settings → Cloud connections** stores a hosted project's credentials. **Apps → New app → Import from Supabase cloud** then creates a Supabase app with its database, storage files, edge functions and cron jobs. The database is reached with `sslmode=verify-full`: put Supabase's root certificates (`prod-ca-2021.crt` and `prod-ca-2025.crt` from [supabase/cli](https://github.com/supabase/cli)) into `certs/supabase-root-ca.pem`, or point `CLOUD_SYNC_SUPABASE_CA_FILE` at your own bundle.

### Teams, roles and the API

Everything belongs to a **team**. The first account becomes the instance administrator; after that, people join through invites. Roles: **owner**, **admin**, **developer** (deploy and operate, restore backups) and **viewer** (read-only, secrets hidden), defined in `src/config/permissions.ts`.

API tokens (Settings → API tokens) call the REST API at `/api/v1` with `Authorization: Bearer nbk_…`. Tokens are shown once, stored as a hash, expire, are rate limited, and every action is audited. The OpenAPI document is at `/api/v1/openapi.json`.

```bash
curl -H "Authorization: Bearer $TOKEN" https://panel.example.com/api/v1/apps
curl -X POST -H "Authorization: Bearer $TOKEN" https://panel.example.com/api/v1/apps/<appId>/redeploy
curl -N -H "Authorization: Bearer $TOKEN" https://panel.example.com/api/v1/jobs/<jobId>/stream
```

#### MCP server

AI agents (Claude Code, Cursor, …) can drive the panel through its MCP server at `/api/mcp` (Streamable HTTP, stateless), with the same API tokens:

```bash
claude mcp add --transport http nitrobase https://panel.example.com/api/mcp \
  --header "Authorization: Bearer nbk_…"
```

Its tools are generated from the REST API (`list_apps`, `deploy_app`, `get_job`, …), so every REST operation is a tool. An agent only sees the tools its token's permissions allow; read-only and destructive tools are marked as such. Deploys and backups return a job id to poll with `get_job`. Actions are audited like REST calls, tagged `channel: mcp`.

Settings → API tokens has a **Connect an AI agent** panel with the endpoint URL and copyable setup for Claude Code and for clients that read an `mcpServers` JSON config (Cursor, `.mcp.json`); a new token's one-time reveal shows the same snippets with the token filled in. Two token presets fit agents: **AI agent (read-only)** (`server.view`, `app.view`, `database.view`, `backup.view`, `monitoring.view`: every passive read-only tool; dry-run/container probes such as `preflight_app`, `inspect_git_repo` and `query_database` need their action permission) and **AI agent (operator)** (those plus `app.deploy`, `app.env.edit`, `app.source.manage`, `domain.manage`, `database.manage`, `database.write`, `backup.create` and `backup.drill`: every tool across marketplace and Git apps, environment variables and ports, domains, standalone databases and links, backups and restore drills, while keeping secret-reveal and app-deletion permissions off). Most clients ask before running a tool marked destructive. A JSON config with the token in it holds a secret: keep it in your user-level config (e.g. `~/.cursor/mcp.json`), never in a repository's `.mcp.json`, and never commit it; `claude mcp add` stores the token in your local Claude Code config.

## Development

**Requirements:** [Bun](https://bun.sh) and Docker (for the local PostgreSQL).

```bash
bun install
cp .env.example .env.local        # fill in the secrets: openssl rand -hex 32
docker compose up -d postgres     # PostgreSQL on 127.0.0.1:5443
bun run db:migrate
bun run dev                       # http://localhost:3000
```

| Command | What it does |
|---|---|
| `bun run dev` | Dev server with hot reload |
| `bun run build` | Production build |
| `bun run typecheck` | TypeScript |
| `bun run check` | Biome lint and format check |
| `bun run test` | Vitest |
| `bun run i18n:extract && bun run i18n:compile` | Update and compile the translation catalogs |
| `bun run db:generate` | New Drizzle migration from the schema |

### Releasing

Releases are built by GitHub Actions (`.github/workflows/release.yml`) from a version tag:

1. Bump `version` in `package.json` (semver, e.g. `0.1.0` or `0.2.0-beta.1`) and the `VERSION=` example under [Install](#install). For the first stable release, also switch the installer commands under [Install](#install) from `:beta` to `:latest` (a test checks both). Commit and push to `main`.
2. Tag the commit and push the tag to GitHub: `git tag v0.2.0 && git push origin v0.2.0`.

The workflow then:

- runs the CI checks;
- fails if the tag is not `v` + the `package.json` version;
- builds `linux/amd64` and `linux/arm64` and pushes `ghcr.io/aydengroup/nitrobase:<version>` and the installer image `ghcr.io/aydengroup/nitrobase-installer:<version>`, plus `:latest` when it is the highest stable version, or `:beta` for a pre-release (`:latest` stays on the latest stable);
- creates the GitHub Release, marked as a pre-release for `-` versions, with generated notes and `docker-compose.prod.yml`, `install.sh` and `env.example` attached. It becomes the "latest" release only when it is the highest stable version, so a backport tag (`v1.2.4` after `v1.3.0`) leaves `v1.3.0` as latest, for both the Release and the `:latest` image.

GHCR creates a new package as private. After the first release, make both packages public under the organization's **Packages** → package → **Package settings** → **Change visibility**: `nitrobase` (the panel) and `nitrobase-installer`. Until then, `docker run` and `docker compose pull` of these images fail for everyone else with "denied" or "manifest unknown".

### Database migrations

The schema lives in `src/db/schema/*.ts`, and `drizzle/` starts from a single baseline (`0000_baseline.sql`). To change the schema, edit `src/db/schema/`, run `bun run db:generate` (commit the new SQL file and its snapshot), then `bun run db:migrate`. SQL that Drizzle cannot express from the schema, such as triggers or data fixes, goes into a custom migration: `bunx drizzle-kit generate --custom --name <name>`.

### Environment

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string. |
| `ENCRYPTION_KEY` | yes | ≥ 32 random characters. Encrypts secrets at rest; changing it makes them unreadable. |
| `SESSION_SECRET` | yes | ≥ 32 random characters. Seals the session cookie. |
| `APP_URL` | no | Public URL of the panel; cookies are `Secure` only when it starts with `https://`. |
| `ACME_EMAIL` | no | Let's Encrypt account email; defaults to the administrator's email. |
| `GITHUB_TOKEN` | no | Raises GitHub API rate limits when listing template versions. |

The server refuses to start when a required secret is missing, too short or a known placeholder. Every other setting, with its default, lives in `src/config/server.ts`.

### Tech stack

- **Runtime:** Bun · **Framework:** TanStack Start (React 19, nitro)
- **Data:** TanStack Router and Query · PostgreSQL with Drizzle ORM
- **UI:** Mantine 9 · Lucide icons · React Compiler
- **i18n:** Lingui (English source, Vietnamese translation)
- **Infrastructure:** ssh2 · Docker · Traefik v3 · Cloudflare Tunnel

### Project layout

```text
src/
  features/<feature>/   # <x>.functions.ts (server functions), <x>.server.ts (logic), schema.ts, <x>.query.ts
  components/           # Mantine UI, by feature, plus ui/
  routes/               # thin TanStack routes (+ api/ file routes)
  config/               # registries and settings: permissions, statuses, identifiers, server config
  server/
    services/           # executor (SSH/local), server setup, templates engine, monitoring, backups
    routes/             # nitro routes (terminal WebSocket)
    plugins/            # startup plugin
  locales/              # Lingui catalogs
templates/              # app templates (see templates/README.md)
drizzle/                # SQL migrations (one baseline + later changes)
scripts/                # installer and maintenance scripts
```

### Contributing

Issues and pull requests are welcome. Before opening a pull request, make sure `bun run typecheck`, `bun run check` and `bun run test` pass, and that new UI text is extracted and translated (`bun run i18n:extract`). Commits follow [Conventional Commits](https://www.conventionalcommits.org/), checked by a commit hook.

## License

Nitrobase is **fair source**, released under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE.md) (FSL-1.1-ALv2).

- You may use, copy, modify and self-host Nitrobase for any purpose, including inside your company and for your clients, **except** to offer a product or service that competes with Nitrobase.
- Every release automatically becomes available under the **Apache License 2.0** two years after it is published.

Copyright © 2026 Jimmy Phong.
