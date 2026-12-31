# Installing Vault Cortex for a user (guide for AI agents)

A user asked you to install Vault Cortex, a server that lets AI apps search, read and
write the user's Obsidian vault. It runs in one Docker container, and the apps connect
to its web address. Nothing is installed in Obsidian.

Work through the sections in order. Sections 3, 4 and 5 are three setups: do only the
one that section 2 picks. In this guide, "this computer" is the user's computer that you
are running on. If you are running on the user's server itself, the setup is section 5.

Four other guides hold the details: [local](./deploy/local/README.md) for this computer,
[remote](./deploy/remote/README.md) for the user's own server,
[Railway](./deploy/railway/README.md) and [Render](./deploy/render/README.md). When a
step links to a section of one of them, read that whole section before you do the step.

Links are relative to this file on GitHub, so `./deploy/local/README.md` is:

- for you:
  `https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/local/README.md`
- for the user, who can't open a relative link:
  `https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md`

## Rules for the whole install

- **Say what you will do and wait for a yes** before you install software, start the
  server, send the user to pay for something, or change an app's settings or an existing
  install. One yes can cover a list of steps.
- **Keep secrets out of the conversation.** The secrets are the server's token
  (`MCP_AUTH_TOKEN`), the secret of every other person who gets access to the vault, the
  Obsidian Sync token, the Obsidian password and two-factor code, and the vault's
  encryption password. The user types each one into the page, form or prompt that asks
  for it.
- **Never run a command that can show you a secret:** `vault-cortex init` without
  `--yes`, `docker inspect`, `docker compose config`, `printenv` in the container, or
  anything that lists a Railway or Render service's variables.
- **Never open or print `.env`,** the file with an install's settings and its token. The
  commands in this guide read and change it without showing you the token.
- **The user runs these in their own terminal,** because each shows or asks for a
  secret: `vault-cortex init --mode remote`, `get-sync-token`, `member add`,
  `get-auth-token` without `--copy`, `member get-secret` without `--copy`, and the
  **Manual setup** of the local or remote guide. The user also runs any other command
  that you can't run. Ask the user whether a command worked, never for its whole output.
- **An install on this computer can be someone else's.** If it is, connect no app to it
  and change nothing in it.
- **A step failed?** Stop and tell the user. Once the server has started, its log helps.
  On this computer, run `npx -y vault-cortex@latest logs --dir "<install folder>"` with
  the install's folder. On the user's own server, the user runs the same command there.
  On Railway or Render, the user opens the log on the site. The user then reads you the
  line with the error. Then use **Troubleshooting** in the guide for that setup.

## 1. Ask

Ask only what you can't find out yourself, and say why you ask.

1. **Which AI apps should use your vault, and on which devices?** The answer decides
   where the server can run. claude.ai and the Claude mobile app connect from the
   internet, even when the user opens claude.ai on this computer.
2. **Do you have Obsidian Sync?** Ask this only when an app is on claude.ai, a phone or
   a computer outside the home. For those apps, the server usually runs on another
   machine, which gets the vault through Obsidian Sync. If the user doesn't have it, or
   doesn't want to pay for hosting, ask whether the computer with the vault can stay on.
3. **Do you have a server of your own, or should a hosting service run Vault Cortex?**
   Ask this only when the answer to question 2 is yes.
4. **May the apps change your notes, only add new ones, or only read them?** By default
   they can change them. Apps that only add can create notes and files, but can't change
   or delete any that exist, not even one they just made. So they can't tick off a task,
   or add one to a note that is already there. Both limits apply only to what goes
   through Vault Cortex. An app such as Claude Code can still change files on this
   computer with its own tools.
5. **May the server keep a memory folder in your vault?** By default the server creates
   the folder `About Me/` with starter notes, where the apps save what they learn about
   the user. Skip this question when the apps only read, because then the server creates
   no folder. Apps that only add can read the folder and create notes in it, but can't
   add to the notes that are there.

## 2. Choose

| Where the apps are                                                | Obsidian Sync      | Setup                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only on this computer, such as Claude Code or Cursor              | Not needed         | [This computer](#3-this-computer)                                                                                                                                                                                                                                                                                                              |
| On this computer and on others in the same home                   | Not needed         | [This computer](#3-this-computer), if it holds the vault. If another computer does, the user starts you there. Apps on the other computers then change that one vault, but only while the computer that holds it is awake                                                                                                                      |
| claude.ai, a phone or computers elsewhere; the user has no server | They have it       | [One click on Railway or Render](#4-one-click-on-railway-or-render), which costs money every month. Apps on this computer can use it too. If the user doesn't want to pay for that, offer [this computer](#3-this-computer) with an `https` address, as in the last row                                                                        |
| claude.ai, a phone or computers elsewhere; the user has a server  | They have it       | [Their own server](#5-their-own-server). Apps on this computer can use it too                                                                                                                                                                                                                                                                  |
| claude.ai, a phone or computers elsewhere                         | They don't have it | The user picks one of two options: get [Obsidian Sync](https://obsidian.md/sync) and follow one of the two rows above, or use [this computer](#3-this-computer) with an `https` address. The second is free with Tailscale Funnel. That setup works only while this computer is awake, and the apps see the notes as they are on this computer |

Before the user picks a setup with Obsidian Sync, tell them what each setup costs and
which account it needs. The table under
[Remote](./README.md#remote-access-from-anywhere) in the README has both, and the line
below it has the price of Obsidian Sync. If a hosting service will run the server, the
user picks Railway or Render from that table.

## 3. This computer

On Windows or in WSL, read [Windows](./deploy/local/README.md#windows-docker-desktop)
first.

1. **Check what is on this computer.**
   - **Docker:** run `docker info`. If it fails, the user starts Docker, or first
     installs it from [Docker](https://docs.docker.com/get-docker/).
   - **Node.js:** run `node --version`. If Node.js is missing or older than 22.12, the
     user installs it from [Node.js](https://nodejs.org/en/download). Connecting Claude
     Desktop needs Node.js as well. If the user doesn't want to install it, do step 2,
     follow [Without Node.js](#without-nodejs) in place of steps 3 to 6, and then
     continue at step 7.
   - **Other installs:** run `npx -y vault-cortex@latest list`. If it shows an install,
     ask the user whose it is and which vault it serves:
     - **The user's own, for this vault:** use it. Follow
       [An install that is already here](#an-install-that-is-already-here) in place of
       steps 2 to 6, and then continue at step 7.
     - **Any other:** leave it as it is, and make a new install. In step 3, add
       `--instance-name <new name> --port <free port>` after `--dir "<install folder>"`.
2. **Find the vault folder.** Ask the user for it, or offer to look for folders that
   hold `.obsidian`. Go on when the user has confirmed the folder.
3. **Create the install.** Pick the `<install folder>`: a folder that doesn't exist yet,
   outside the vault and outside any code project, such as `vault-cortex` in the user's
   home folder. Use its full path in every command.

   ```bash
   npx -y vault-cortex@latest init --yes --vault-path "<vault folder>" --dir "<install folder>"
   ```

   The output must say `Generated MCP auth token (saved to .env)`. `init` doesn't start
   the server. Its output says how to start the server and connect an app, but go on
   with step 4 instead.

4. **Apply the user's answers from section 1.** The command below is the settings
   command. Later steps use it again, with other settings in place of `"TZ=…"`. It
   writes each `"NAME=value"` at the end of the command into `.env`, then prints the
   main settings without the token:

   ```bash
   node -e "const fs=require('fs'),[f,...sets]=process.argv.slice(1);let s=fs.readFileSync(f,'utf8');for(const x of sets){const k=x.split('=')[0],r=['','# ?'].map(p=>new RegExp('^'+p+k+'=.*','m')).find(r=>r.test(s));s=r?s.replace(r,()=>x):s.trimEnd()+'\n'+x+'\n'}if(sets.length)fs.writeFileSync(f,s);console.log(s.match(/^(INSTANCE_NAME|VAULT_PATH|VAULT_NAME|TZ|READONLY_MODE|CREATE_ONLY_MODE|MEMORY_ENABLED|PORT|PUBLIC_URL|BIND_ADDRESS|TRUST_PROXY_HOPS|WINDOWS_MODE|UPLOAD_LINKS_ENABLED)=.*/gm))" "<install folder>/.env" "TZ=<the user's timezone, such as America/Toronto>"
   ```

   - If the apps only read: add `"READONLY_MODE=true"`.
   - If the apps only add: add `"CREATE_ONLY_MODE=true"`.
   - If the user wants no memory folder: add `"MEMORY_ENABLED=false"`.
   - In WSL, with the vault under `/mnt/`: add `"WINDOWS_MODE=true"`.

   Go on only when the printed settings match the answers.

5. **Start the server.** First run `docker pull ghcr.io/aliasunder/vault-cortex:latest`,
   which doesn't change any server that is already running. Then run the command below.
   Together, the two can take ten minutes.

   ```bash
   npx -y vault-cortex@latest start --dir "<install folder>"
   ```

   If `start` says that the port is in use, pick a free one, such as 8001. Run the
   settings command with `"PORT=8001" "PUBLIC_URL=http://localhost:8001"`, then start
   again.

6. **Check the server.** `start` prints the server's address, such as
   `http://localhost:8000/mcp`. Section 6 calls this address `<address>`. Run `curl` on
   the address with `/healthz` in place of `/mcp`. The answer must be `{"ok":true}`. The
   server can take a few seconds to answer after it starts.

7. **Only for claude.ai, a phone or computers elsewhere: get an `https` address.** Skip
   this step if `<address>` already starts with `https`. Tell the user that with an
   `https` address, anyone on the internet can open the server's consent page, which
   asks for the token, and wait for a yes. The user sets up one of these on this
   computer:
   - Without a domain: [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), which
     is free. Follow [Set up Tailscale Funnel](#set-up-tailscale-funnel).
   - With a domain: a Cloudflare Tunnel or a reverse proxy, as
     [HTTPS access](./deploy/remote/README.md#https-access) shows.

   From here on, `<https address>` stands for the address that the user gets. Run the
   settings command with `"PUBLIC_URL=<https address>"` and `"TRUST_PROXY_HOPS=1"`.
   Leave off any `/` or path at the end of the address. Then run
   `npx -y vault-cortex@latest restart --dir "<install folder>"`, and check
   `<https address>/healthz` as in step 6. From now on, `<address>` is
   `<https address>/mcp` for every app.

8. **Only for other computers in the same home, if `<address>` doesn't start with
   `https`.** Read
   [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network).
   Give the user the warning about the network from that section, and wait for a yes.
   Run the settings command with `"BIND_ADDRESS=0.0.0.0"`, then run `restart` as in
   step 7. On the other computers, `<address>` is
   `http://<this computer's network address>:8000/mcp`, with the server's own port if it
   isn't 8000. The user first opens that address there with `/healthz` in place of
   `/mcp`.

### Set up Tailscale Funnel

If the computer doesn't have Tailscale yet, the user installs it from
[Tailscale's website](https://tailscale.com/download) and signs in with a free account.
Then they run two commands. On Linux, both need `sudo` in front. On Windows, both need a
terminal opened as administrator. If a Mac's terminal doesn't find `tailscale`, the user
writes `/Applications/Tailscale.app/Contents/MacOS/Tailscale` in its place.

1. `tailscale funnel status`. The user reads you what it prints, which holds no secret.
   Look for an `https` address with no port number. If that address leads to anything
   but the port of this install, stop before step 2. Step 2 would replace that entry or
   make it public. The user chooses one:
   - Stop sharing what is there, or move it to another port with
     [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve), which shares it
     only with the user's own devices. Then do step 1 again. Vault Cortex can't be the
     one that moves, because claude.ai can't connect to an address with a port number.
   - Keep the entry. Vault Cortex then needs a domain, or the setup in section 4. That
     setup needs Obsidian Sync and costs money every month. If the user picks it, offer
     to stop this install.
2. `tailscale funnel --bg 8000`, with the server's own port if it isn't 8000. The first
   time, it prints a link and waits until the user opens the link and approves Funnel
   for their Tailscale account. Then it prints the address. The address can take ten
   minutes to start working.

If a command fails, offer to [update Tailscale](https://tailscale.com/kb/1067/update),
because an old version may not have Funnel. If it still fails on a Mac, the user
installs the app from [Tailscale's website](https://tailscale.com/download) in place of
the one they have. That app has Funnel, although some of Tailscale's pages say that the
Mac apps don't.

### An install that is already here

For an install on the user's own server (section 5), the user runs these commands there
and reads you what they print. None of them prints a secret.

1. The folder that `list` shows for the install is the `<install folder>`. If `list`
   shows the install as `data only`, its container was removed, and `list` shows no
   folder. Ask the user for the folder that holds its `.env`. If that folder is gone,
   make a new install with the steps of section 3 or 5, add `--instance-name <its name>`
   right after `init`, and skip the rest of this list.
2. Run the settings command from section 3, step 4 with no setting at its end. It then
   only prints the settings. The `INSTANCE_NAME` and the vault that it prints must be
   this install's own. If they aren't, ask the user for the right folder. If no
   `INSTANCE_NAME` is printed, it is `vault-cortex`. Offer to change each of the other
   settings that doesn't match the user's answers.
3. If you changed a setting, or `list` shows the install as `stopped` or `data only`,
   run one of these:
   - **For most installs:** `npx -y vault-cortex@latest restart --dir "<install folder>"`.
     If you turned on `CREATE_ONLY_MODE`, run `upgrade` in place of `restart`, because an
     older server ignores that setting.
   - **If the `MANAGED BY` column of `list` says `compose`, or a `data only` install has a
     `docker-compose.yml` in its folder:** `docker compose up -d` in that folder. Also use
     that command wherever section 3, step 7 or 8 says `restart`. If you turned on
     `CREATE_ONLY_MODE`, first do two things. Add the line `env_file: .env` to
     `docker-compose.yml` if it isn't there, as **Changed `.env`?** under **Restart** in
     the guide for the setup says. Then run `docker compose pull`.
4. `<address>` is the `PUBLIC_URL` that the settings command printed, with `/mcp` at its
   end. Check the server as in section 3, step 6.

### Without Node.js

Lead the user through **Manual setup** under [Setup](./deploy/local/README.md#setup) in
the local guide, in this order:

1. You run `docker ps -a`. If its `IMAGE` column shows
   `ghcr.io/aliasunder/vault-cortex`, an install is already here. Ask the user whose it
   is and which vault it serves:
   - The user's own, for this vault: use it. Ask the user for its folder, and for the
     settings that step 3 of this list names, all but the token. The user changes only
     what doesn't match their answers, and never the token. Skip step 2. If nothing
     changed and the server is running, also skip the two commands of step 4.
   - Any other: leave it as it is. In step 3 of this list, the user also sets
     `INSTANCE_NAME` to a new name, `PORT` to a free port, and `PUBLIC_URL` to
     `http://localhost:` with that port.
2. The user makes a new folder outside the vault. In it, they download the two files
   that Manual setup names, and make `.env` as Manual setup shows. On Windows, the
   download command is `curl.exe`, not `curl`.
3. In `.env`, the user sets `MCP_AUTH_TOKEN` and `VAULT_PATH`, and sets `TZ` to their
   timezone. They also set `READONLY_MODE=true` if the apps only read,
   `CREATE_ONLY_MODE=true` if they only add, `MEMORY_ENABLED=false` for no memory
   folder, and `WINDOWS_MODE=true` on Windows. A setting whose line starts with `#` is
   off, so they also delete the `#` on each line they set. If the file has no line for a
   setting, they add one at the end. Ask them to read these settings to you, all but the
   token.
4. For an install that was already here, `docker-compose.yml` needs the line
   `env_file: .env`, as **Changed `.env`?** under **Restart** in the local guide says.
   The user runs `docker compose pull` and then `docker compose up -d` in that folder.
   `<address>` is `http://localhost:8000/mcp`, with the user's own port if it
   isn't 8000. For an install that was already here, ask the user for its `PUBLIC_URL`.
   `<address>` is then that URL with `/mcp` at its end. Check the server as in step 6
   above.

Where step 7 or 8 above uses the settings command or `restart`, the user edits `.env`
and runs `docker compose up -d` again instead. For the server's log, the command is
`docker compose logs`.

## 4. One click on Railway or Render

The user does the clicking. Read the whole [Railway guide](./deploy/railway/README.md)
or [Render guide](./deploy/render/README.md), then lead the user through it in the order
below. Steps 1, 2, 3 and 5 are named after the sections of that guide:

1. **Prerequisites,** once the user agrees to the cost. On Railway, the paid plan has to
   be active before the deploy.
2. **Deploy.** Give the user the link behind the guide's deploy button, and explain each
   field of the form that the link opens:
   - `VAULT_NAME` is the exact name of the vault in Obsidian Sync.
   - `OBSIDIAN_AUTH_TOKEN` stays empty, because the user signs in to Obsidian in step 5.
3. **Your URL and token.** Ask the user for the address, which is `https://<host>`
   below. The user saves the token, `MCP_AUTH_TOKEN`, in a safe place such as a password
   manager, because the setup page and each app ask for it.
4. **Read only, add only, or no memory folder.** Skip this step if the apps may change
   notes and the user wants the memory folder. The user sets what applies, in the same
   place as the token, and deploys the change. If a setting isn't in the list, they add
   it as a new variable:
   - read only: `READONLY_MODE` to `true`
   - add only: `CREATE_ONLY_MODE` to `true`
   - no memory folder: `MEMORY_ENABLED` to `false`

   Wait until the change is live before step 5, because the server creates the memory
   folder once the user has signed in to Obsidian.

5. **Sign in to Obsidian Sync.** The user opens the server's setup page,
   `https://<host>/setup`, and keeps it open until it says that the vault is ready.
6. **Check the server.** `curl https://<host>/healthz` answers `{"ok":true}` once the
   vault is downloaded, which can take several minutes. If the answer has
   `"mode":"setup"`, the user still has to sign in on the setup page. `<address>` in
   section 6 is `https://<host>/mcp`.

## 5. Their own server

These steps happen on the user's server. Run a command yourself only if you are running
on that server, or in a shell on it that the user opened for you. Otherwise give the
command to the user. Steps 1 to 3 are named after the sections of the
[remote guide](./deploy/remote/README.md) that go with them:

1. **Prerequisites.** Besides what that section lists, the user needs Node.js 22.12 or
   newer. See **Don't have Node.js installed?** under **Setup** for Ubuntu or Debian, or
   [Node.js](https://nodejs.org/en/download) for another system. Then run
   `npx vault-cortex@latest list`, which shows the installs on the server. If you can't
   run it, ask the user to read you its rows, which hold no secret. If there is an
   install, ask whose it is and which vault it serves:
   - **The user's own, for this vault:** use it. Follow
     [An install that is already here](#an-install-that-is-already-here), then continue
     at step 5. If item 2 of that list prints a `PUBLIC_URL` that doesn't start with
     `https`, stop before item 3 and do step 2 below with the server's port. Then the
     user runs the settings command with `"PUBLIC_URL=<https address>"` and the two
     settings of step 4, and you continue with item 3.
   - **Any other:** leave it as it is. Pick a new name and a free port. Use that port in
     place of 8000 in step 2, and add `--instance-name <new name> --port <free port>` to
     the command in step 3.
2. **HTTPS access.** For a new install, the user first runs `curl http://localhost:8000`
   on the server. It must fail to connect, because this step makes whatever answers
   there reachable from the internet. If something answers, pick a free port, use it in
   place of 8000 here, and add `--port <free port>` to the command in step 3. Then the
   user sets up one of these for that port, and none of the section's other options:
   - With a domain: a Cloudflare Tunnel or a reverse proxy.
   - Without a domain: Tailscale Funnel. The user follows
     [Set up Tailscale Funnel](#set-up-tailscale-funnel) on the server.

   If **HTTPS access** tells the user to change `.env`, leave that for steps 3 and 4.
   Ask the user for the `https` address that they get. From here on, it is
   `<https address>`. It works only once the server is running.

3. **Setup.** The user runs this command in a terminal on the server:

   ```bash
   npx vault-cortex@latest init --mode remote
   ```

   - `init` first asks for a folder. Ask the user for its full path, which is the
     `<install folder>`.
   - When `init` asks for the public URL, the user enters `<https address>`.
   - In the list of optional settings, the user picks **Timezone**. If the apps only
     read, the user also picks **Read-only mode** and turns it on. For no memory folder,
     the user also picks **Memory layer** and turns it off.
   - At the end, `init` offers to start the server. The user says no, because step 4
     comes first.

4. **Close the port, then start.** The user runs the settings command from section 3,
   step 4, with `"BIND_ADDRESS=127.0.0.1" "TRUST_PROXY_HOPS=1"`. If the apps only add,
   they also give it `"CREATE_ONLY_MODE=true"`. Then they run
   `docker pull ghcr.io/aliasunder/vault-cortex:remote` and
   `npx vault-cortex@latest start --dir "<install folder>"`. If the tunnel or proxy runs
   in a container of its own, they also connect it to the server's container, as **Close
   port 8000** under [Hardening](./deploy/remote/README.md#hardening-recommended) says.
5. **Check the server.** `curl <https address>/healthz` answers `{"ok":true}` once the
   vault is downloaded. If the answer has `"mode":"setup"`, the user still has to sign
   in to Obsidian at `<https address>/setup`. `<address>` in section 6 is
   `<https address>/mcp`.

## 6. Connect the AI apps

1. **Make sure the user has the token when step 2 needs it.** They copy it only when
   they are about to paste it, because anything they copy afterwards, such as
   `<address>`, replaces it on the clipboard.
   - After Railway or Render, the user has it already.
   - If the install is on this computer, and the user will paste the token on this
     computer too, offer to copy it for them. Ask them to tell you when they are ready
     to paste it, for example when the consent page is open. Then run this command. It
     must say `Auth token copied`.

     ```bash
     npx -y vault-cortex@latest get-auth-token --copy --dir "<install folder>"
     ```

   - Otherwise, or if the token wasn't copied, the user runs this command in a terminal
     on the computer that has the install. It shows the token under `Auth token:`.

     ```bash
     npx vault-cortex@latest get-auth-token --dir "<install folder>"
     ```

   - If that computer doesn't have Node.js 22.12 or newer, neither command works. The
     user then opens `<install folder>/.env` themselves and copies what follows
     `MCP_AUTH_TOKEN=`. Most file managers hide a file with this name.

2. **Add the server to each app,** one app after the other. When the user signs in from
   the app, the server's consent page opens in their browser. There they paste the token
   and approve.
   - `<name>` is `vault-cortex`. First look at the servers that the app has, with a
     command such as `claude mcp list` or `codex mcp list`:
     - One at `<address>`, under any name: keep it, and go on to the next app.
     - One at the address that this server had before its `PUBLIC_URL` changed: remove
       it, because the app can no longer sign in there. Then add the server at
       `<address>`.
     - Another server with the name `<name>`: use another name.
   - An app's settings file can hold keys for other servers, so never print the file.
     Change it with a script that prints only the names and addresses of its servers and
     keeps every other entry.
   - For an app on another computer, the user does the steps of both columns, **You**
     and **The user**, on that computer. If `<address>` starts with `http:` there, the
     app can't use the consent page. The user then skips the sign-in and adds the token
     as a header, `Authorization: Bearer <token>`.
     [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network)
     shows how for Claude Code and Claude Desktop. For another app, look up how it takes
     a header.
   - For an app that can't sign in through a browser, the user adds the same header.

   | App                                                                                                                | You                                                                                                                                                                                                                              | The user                                                                                                                                                                           |
   | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Claude Code                                                                                                        | `claude mcp add --scope user --transport http <name> <address>`                                                                                                                                                                  | Runs `claude mcp login <name>` in their own terminal, or `/mcp` in a new session                                                                                                   |
   | Codex                                                                                                              | `codex mcp add <name> --url <address>`, in the background, because it waits until the user has approved                                                                                                                          | Approves                                                                                                                                                                           |
   | OpenCode                                                                                                           | `opencode mcp add --global --url <address> <name>`                                                                                                                                                                               | Runs `opencode mcp auth <name>` in their own terminal                                                                                                                              |
   | Cursor                                                                                                             | Add `"<name>": { "url": "<address>" }` under `mcpServers` in `~/.cursor/mcp.json`                                                                                                                                                | Signs in from Cursor's MCP settings                                                                                                                                                |
   | Cline                                                                                                              | Add `"<name>": { "type": "streamableHttp", "url": "<address>" }` under `mcpServers` in Cline's MCP settings file. The user clicks **Configure MCP Servers** and tells you its path                                               | Clicks **Authenticate**                                                                                                                                                            |
   | claude.ai, Claude mobile and Claude Desktop, with an `https` address                                               | Explain the steps                                                                                                                                                                                                                | On claude.ai in a browser, or in Claude Desktop: Settings → Connectors → **Add custom connector**. The phone app then has it too. The free Claude plan allows one custom connector |
   | Claude Desktop with an `http` address on this computer, and any app that only starts local programs; needs Node.js | Add the first settings block under [Claude Desktop](./deploy/local/README.md#claude-desktop), even on Windows, with `<name>` and `<address>`. Leave out `"--header"` and the line after it, so that `args` ends with the address | Restarts the app and approves                                                                                                                                                      |
   | Any other                                                                                                          | Look up how it adds a remote (HTTP) MCP server                                                                                                                                                                                   | Approves                                                                                                                                                                           |

## 7. Check and hand over

1. **Search the vault from each connected app** for something that the user knows is in
   it. You search in the app you run in, and the user searches in the others. An app
   that was open during the install, yours included, may need a new session before it
   can use the server.
2. **Only if the apps only add: check the limit.** Look at the tools that a connected
   app has from Vault Cortex. If you have none of them yourself, the user asks one of
   their apps for the names.
   - `vault_write_note` must be there. If it isn't, `READONLY_MODE` is `true`, and it wins
     over `CREATE_ONLY_MODE`. Set it to `false`.
   - `vault_replace_in_note` must not be there. If it is, the limit isn't on. Run
     `npx -y vault-cortex@latest upgrade --dir "<install folder>"`. Without the CLI, follow
     **Updating** in the guide for the setup, and with Compose also **Changed `.env`?**
     under **Restart**. Then check again in a new session of the app.
3. **On Railway or Render, offer the steps under Security** in that guide, two-factor
   sign-in for the hosting account first. On Railway, one step seals the token, which
   hides it for good. Before that step, make sure that the user has saved the token.
4. **Tell the user what they have now:**
   - the setup, its address and the connected apps
   - if the apps only add: what the limit doesn't stop, from **Create-only mode** in the
     [local guide](./deploy/local/README.md#create-only-mode) for this computer, or in the
     [remote guide](./deploy/remote/README.md#create-only-mode) for the other setups
   - for this computer or their own server: the install folder, and how to see the token
     again, as in section 6, step 1
   - how to update, stop and change the install:
     - for an install made with `npx vault-cortex`: the
       [CLI commands](./cli/README.md#commands), each with `--dir "<install folder>"`
     - after Manual setup: **Updating**, **Restart** and **Stop** in the guide for that
       setup
     - on Railway or Render: the Railway or Render guide
   - after Tailscale Funnel: with a new Tailscale account, each computer has to sign in
     again after 180 days. If that doesn't happen, the `https` address stops working.
     The user can
     [switch the 180-day limit off](https://tailscale.com/kb/1028/key-expiry) for the
     computer that runs the server
   - one thing to try first, such as asking for the open tasks in their vault
5. **Show the user what else they can set.** Give each setting one sentence and its
   link, and offer to help. To build a setting's link, take its cell in the column for
   the user's setup and put
   `https://github.com/aliasunder/vault-cortex/blob/main/deploy/` in front of it:

   | Setting                                                                                                             | This computer                                         | Their own server                                       | Railway                                                 | Render                                                 |
   | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------ |
   | Other people, each with their own secret and access to the whole vault                                              | `local/README.md#sharing-a-vault-with-several-people` | `remote/README.md#sharing-a-vault-with-several-people` | `railway/README.md#sharing-a-vault-with-several-people` | `render/README.md#sharing-a-vault-with-several-people` |
   | Search by meaning in another language; the default is made for English                                              | `local/README.md#search-in-another-language`          | `remote/README.md#search-in-another-language`          | `remote/README.md#search-in-another-language`           | `remote/README.md#search-in-another-language`          |
   | Upload links, which let an agent that runs commands save large images and PDFs; not available if the apps only read | `local/README.md#upload-links`                        | `remote/README.md#upload-links`                        | `remote/README.md#upload-links`                         | `remote/README.md#upload-links`                        |
   | **Vault configuration sync** in Obsidian's Sync settings, which tells the server where the daily notes are          | Not needed                                            | `remote/README.md#daily-notes`                         | `remote/README.md#daily-notes`                          | `remote/README.md#daily-notes`                         |
   | All settings                                                                                                        | `local/README.md#configuration`                       | `remote/README.md#configuration`                       | `railway/README.md#configuration`                       | `render/README.md#configuration`                       |
