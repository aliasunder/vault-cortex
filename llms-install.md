# Installing Vault Cortex for a user (guide for AI agents)

A user asked you to install Vault Cortex, a server that lets AI apps search,
read and write their Obsidian vault. It runs in one Docker container, and the
apps connect to its web address. Nothing is installed in Obsidian.

Work through the sections in order: ask, choose, install, connect, check. In this
guide, "this computer" is the user's computer that you are running on.

Four other guides hold the details: [local](./deploy/local/README.md) for this
computer, [remote](./deploy/remote/README.md) for the user's own server,
[Railway](./deploy/railway/README.md) and [Render](./deploy/render/README.md). When a
step links a section, read that whole section first.

Links are relative to this file on GitHub, so `./deploy/local/README.md` is:

- for you: `https://raw.githubusercontent.com/aliasunder/vault-cortex/main/deploy/local/README.md`
- for the user, who can't open a relative link:
  `https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md`

## Rules for the whole install

- **Say what you will do and wait for a yes** before you install software, start
  the server, send the user to pay for something, or change an app's settings or an
  existing install. One yes can cover a list of steps.
- **Keep secrets out of the conversation:** the server's token (`MCP_AUTH_TOKEN`), the
  secret of anyone who shares the vault, the Obsidian password and two-factor code, and
  the vault's encryption password. The user types each one into the page, form or prompt
  that asks for it.
- **Never run what shows you a secret:** `vault-cortex init` in any form but the one in
  section 3, `docker inspect`, `docker compose config`, `printenv` in the container, or
  anything that lists a Railway or Render service's variables.
- **Never open or print `.env`,** the file with an install's settings and its token. The
  commands in this guide read and change it without showing you the token.
- **The user runs these in their own terminal,** because they show or ask for a secret:
  `vault-cortex init --mode remote`, `get-sync-token` and `member add`, and a guide's
  **Manual setup**. Any other command you can't run is theirs too. Ask whether it worked,
  never for the whole output.
- **An install on this computer can be someone else's.** Then connect no app to it and
  change nothing.
- **A step failed?** Stop and tell the user. Once the server has started, its log helps:
  `npx -y vault-cortex@latest logs --dir "<install folder>"` on this computer, or the
  error line the user reads to you from anywhere else. Then use **Troubleshooting** in the
  guide for that setup.

## 1. Ask

Ask only what you can't find out yourself, and say why you ask.

1. **Which AI apps should use your vault, and on which devices?** The app decides
   where the server can run. claude.ai and the Claude mobile app connect from the
   internet, even when the user opens claude.ai on this computer.
2. **Do you have Obsidian Sync?** Ask when any app is not on this computer. A server that
   runs elsewhere gets the vault through Obsidian Sync.
3. **Do you have a server of your own, or should a hosting service run it?** Ask when an
   app is not on this computer and the user has Obsidian Sync.
4. **May the apps change your notes, or only read them?** By default they can change
   them.
5. **May the server keep a memory folder in your vault?** By default it creates
   `About Me/` with starter notes, where the apps save what they learn about the user.
   Skip this question when the apps only read, because then no folder is created.

## 2. Choose

| Where the apps are                                               | Obsidian Sync | Setup                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Only on this computer, such as Claude Code or Cursor             | Not needed    | [This computer](#3-this-computer)                                                                                                                                                                                        |
| On this computer and others in the same home                     | Not needed    | [This computer](#3-this-computer), if it holds the vault and stays on. The apps on the others then work in this vault, not in a copy                                                                                     |
| claude.ai, a phone or computers elsewhere; no server of the user | Yes           | [One click on Railway or Render](#4-one-click-on-railway-or-render). Apps on this computer can use it too                                                                                                                |
| claude.ai, a phone or computers elsewhere; the user has a server | Yes           | [Their own server](#5-their-own-server). Apps on this computer can use it too                                                                                                                                            |
| claude.ai, a phone or computers elsewhere                        | No            | The user picks: get [Obsidian Sync](https://obsidian.md/sync) and take one of the two rows above, or use [this computer](#3-this-computer) with an `https` address. That can be free, and works while the computer is on |

Before the user picks a setup with Obsidian Sync, tell them what each one costs and which
account it needs. Both are in the table under
[Remote](./README.md#remote-access-from-anywhere) in the README. Let them pick Railway or
Render from it.

## 3. This computer

On Windows or in WSL, read
[Windows](./deploy/local/README.md#windows-docker-desktop) first.

1. **Check what is here.**
   - `docker info` fails: if Docker is missing, the user installs it from
     [Docker](https://docs.docker.com/get-docker/). If it is installed, they start it.
   - `node --version` is missing or older than 22.12: the user installs it from
     [Node.js](https://nodejs.org/en/download). If they don't want to, do step 2, then
     [Without Node.js](#without-nodejs) in place of the rest.
   - `npx -y vault-cortex@latest list` shows the installs on this computer. If there is
     one, ask whose it is and which vault it serves:
     - **The user's own, for this vault:** use it, as
       [An install that is already here](#an-install-that-is-already-here) says.
     - **Any other:** leave it as it is, and make a new one. In step 3, add
       `--instance-name <new name> --port <free port>` after `--dir "<install folder>"`.
2. **Find the vault:** ask, or offer to look for folders that hold `.obsidian`. The
   user confirms the folder.
3. **Create the install.** This doesn't start the server yet. Pick an `<install folder>`
   that doesn't exist, outside the vault and any code project, such as `vault-cortex` in
   the user's home folder. Put its full path in every command:

   ```bash
   npx -y vault-cortex@latest init --yes --vault-path "/path/to/vault" --dir "<install folder>" 2>&1 | node -e "console.log(require('fs').readFileSync(0,'utf8').replace(/[0-9a-f]{64}/g,'(token hidden)'))"
   ```

   The output must say `Generated MCP auth token (saved to .env)`.

4. **Apply the answers with the settings command.** You put settings at its end, each as
   `"NAME=value"`. It writes them into `.env` and prints the main settings, without the
   token:

   ```bash
   node -e "const fs=require('fs'),[f,...sets]=process.argv.slice(1);let s=fs.readFileSync(f,'utf8');for(const x of sets){const k=x.split('=')[0],r=['','# ?'].map(p=>new RegExp('^'+p+k+'=.*','m')).find(r=>r.test(s));s=r?s.replace(r,()=>x):s+x+'\n'}fs.writeFileSync(f,s);console.log(s.match(/^(TZ|READONLY_MODE|MEMORY_ENABLED|PORT|PUBLIC_URL|BIND_ADDRESS|TRUST_PROXY_HOPS|WINDOWS_MODE|UPLOAD_LINKS_ENABLED)=.*/gm))" "<install folder>/.env" "TZ=<the user's timezone, such as America/Toronto>"
   ```

   - Always set `TZ`.
   - The apps only read: add `"READONLY_MODE=true"`.
   - No memory folder: add `"MEMORY_ENABLED=false"`.
   - In WSL, with the vault under `/mnt/`: add `"WINDOWS_MODE=true"`.

   Go on only when the printed settings match the answers.

5. **Start the server.** If `list` showed no install, first run
   `docker pull ghcr.io/aliasunder/vault-cortex:latest`, or an old copy could start. Allow
   ten minutes for the first download:

   ```bash
   npx -y vault-cortex@latest start --dir "<install folder>"
   ```

   If the port is in use, pick a free one, such as 8001. Run the settings command with
   `"PORT=8001" "PUBLIC_URL=http://localhost:8001"`, and start again.

6. **Check it.** `start` prints the server's address, such as
   `http://localhost:8000/mcp`. Section 6 calls it `<address>`. Run `curl` on it with
   `/healthz` in place of `/mcp`: it answers `{"ok":true}`.
7. **Only for claude.ai, a phone or computers elsewhere: an `https` address.** Tell the
   user that the server's sign-in page can then be opened from the internet, and wait for
   a yes. They set up one of these on this computer:
   - [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), free and with no domain:
     install Tailscale and run `tailscale funnel --bg 8000`, with the server's port. It
     prints the address.
   - With a domain of their own: a Cloudflare Tunnel or a reverse proxy, as
     [HTTPS access](./deploy/remote/README.md#https-access) shows.

   Then run the settings command with `"PUBLIC_URL=<https address>"`, without a path, and
   `"TRUST_PROXY_HOPS=1"`. Run
   `npx -y vault-cortex@latest restart --dir "<install folder>"`, and check
   `<https address>/healthz`. For every app, `<address>` is now `<https address>/mcp`.

8. **Only for other computers in the same home.** Read
   [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network),
   tell the user its warning about the network, and wait for a yes. Run the settings
   command with `"BIND_ADDRESS=0.0.0.0"`, then `restart` as in step 7. On the other
   computers, `<address>` is `http://<this computer's network address>:8000/mcp`.

### An install that is already here

1. If `list` shows it as `data only`, the server was removed and its data is left. Do
   steps 2 to 6, and add `--instance-name <its name>` to `init` in step 3.
2. Otherwise its folder is the `<install folder>`. Run the settings command with no
   setting at its end: it prints the settings and changes nothing. Offer to change what
   doesn't match the user's answers.
3. If you changed a setting or `list` shows the install as `stopped`, run `restart` as in
   step 7. If `MANAGED BY` says `compose`, run `docker compose up -d` in its folder
   instead.
4. `<address>` is the printed `PUBLIC_URL` with `/mcp` at the end. Check it as in step 6.

### Without Node.js

Commands that start with `npx` or `node` don't work here, so the user follows
**Manual setup** under [Setup](./deploy/local/README.md#setup) in the local guide:

1. Run `docker ps -a`. If it shows a container named `vault-cortex`, there is an install
   already: ask whose it is. To make a second one, the user also sets `INSTANCE_NAME`,
   `PORT` and `PUBLIC_URL` in step 3.
2. They download the two files into a new folder outside the vault. On Windows, the
   command is `curl.exe`, not `curl`.
3. In `.env`, they set `MCP_AUTH_TOKEN` and `VAULT_PATH`, and `TZ` to their timezone. They
   also set `READONLY_MODE=true` if the apps only read, `MEMORY_ENABLED=false` for no
   memory folder, and `WINDOWS_MODE=true` on Windows. Ask them to read these settings to
   you, all but the token.
4. They run `docker compose up -d` there. `<address>` is `http://localhost:8000/mcp`, with
   their port. Check it as in step 6.

Where a later step uses the settings command or `restart`, they edit `.env` and run
`docker compose up -d` again. The log is `docker compose logs`.

## 4. One click on Railway or Render

The user does the clicking, because the account, the payment and the passwords
are theirs. Read the whole [Railway guide](./deploy/railway/README.md) or
[Render guide](./deploy/render/README.md), then lead them through it in this order:

1. **Prerequisites,** once the user agrees to the cost. On Railway, the paid plan
   has to be active before the deploy.
2. **Deploy.** Give the user the link behind the guide's deploy button, and explain each
   field of the form it opens.
   - `VAULT_NAME` is the exact name of the vault in Obsidian Sync.
   - `TZ` is their timezone.
   - `OBSIDIAN_AUTH_TOKEN` stays empty, because they sign in to Obsidian later, on the
     server's setup page (step 5).
3. **Your URL and token.** The guide shows where the user finds both. Ask them for the
   address, `https://<host>` below. They save the token, `MCP_AUTH_TOKEN`, in a safe place
   such as a password manager, because the setup page and each app ask for it.
4. **Only if the apps just read, or for no memory folder:** the user sets `READONLY_MODE`
   to `true`, or `MEMORY_ENABLED` to `false`. Both are where the token is, under
   **Variables** on Railway and **Environment** on Render. They deploy the change and wait
   until it is live. This comes before step 5, because the server creates the memory
   folder right after the sign-in.
5. **Sign in to Obsidian Sync.** The user opens the setup page, `https://<host>/setup`,
   and keeps it open until it says that the vault is ready.
6. **Check it.** `curl https://<host>/healthz` answers `{"ok":true}` once the
   vault is downloaded, which can take several minutes. If the answer has
   `"mode":"setup"`, the user still has to sign in on the setup page. `<address>` in
   section 6 is `https://<host>/mcp`.
7. **Security,** once the apps are connected: offer the steps in that section of the
   guide, two-factor sign-in for the hosting account first.

## 5. Their own server

These steps happen on the server. Run a command yourself only in a shell on that
server that the user opened for you; otherwise give it to the user. The section names are
those of the [remote guide](./deploy/remote/README.md):

1. **Prerequisites.** The command in step 3 also needs Node.js 22.12 or newer. **Don't
   have Node.js installed?** under **Setup** shows how to get it. If
   `npx vault-cortex@latest list` shows an install, ask whose it is before you go on.
2. **HTTPS access.** The user picks an option and sets it up for port 8000. With a domain,
   that is a Cloudflare Tunnel or a reverse proxy. Without one, it is Tailscale Funnel, as
   in section 3, step 7. Note its `https` address. It works once the server runs, so leave
   the settings for step 4.
3. **Setup.** The user runs this in a terminal on the server:

   ```bash
   npx vault-cortex@latest init --mode remote
   ```

   - It first asks for a folder. Ask the user for its full path, the `<install folder>`.
   - It asks for the `https` address and offers to sign in to Obsidian Sync.
   - In its list of optional settings, the user picks **Timezone**. They also pick
     **Read-only mode** and turn it on if the apps only read, or **Memory layer** and turn
     it off for no memory folder.
   - At the end, it offers to start the server.

4. **Close the port.** The user sets `BIND_ADDRESS=127.0.0.1` and `TRUST_PROXY_HOPS=1` in
   `<install folder>/.env`, then runs
   `npx vault-cortex@latest restart --dir "<install folder>"`. The server can then be
   reached only through the `https` address.
   [Hardening](./deploy/remote/README.md#hardening-recommended) says why.
5. **Check it.** `curl <https address>/healthz` answers `{"ok":true}` once the vault is
   downloaded. If the answer has `"mode":"setup"`, the user still has to sign in to
   Obsidian at `<https address>/setup`. `<address>` in section 6 is `<https address>/mcp`.

## 6. Connect the AI apps

1. **Make sure the user has the token,** because an app can ask for it as soon as you add
   the server. From Railway or Render, they have it already. Otherwise they open
   `<install folder>/.env` themselves and copy what follows `MCP_AUTH_TOKEN=`. On this
   computer, you can offer to put it on their clipboard. End this command with `pbcopy` on
   macOS, `clip` on Windows, and `wl-copy` or `xclip -selection clipboard` on Linux. It
   prints nothing:

   ```bash
   node -e "const [f,c]=process.argv.slice(1);require('child_process').execSync(c,{input:require('fs').readFileSync(f,'utf8').match(/^MCP_AUTH_TOKEN=(.*)/m)[1].trim(),stdio:['pipe','ignore','ignore']})" "<install folder>/.env" "pbcopy"
   ```

2. **Add the server to each app,** one after the other. The server's consent page then
   opens in the user's browser, where they paste the token and approve.
   - For an app on another computer, the user does both columns of the table, on that
     computer.
   - `<name>` is `vault-cortex`. An app that already has that name at `<address>` is done.
     If it has that name at another address, use another name, because Codex replaces the
     old server without a word.
   - An app's settings file can hold keys for other servers. Change it with a script that
     prints only the names and addresses of its servers, and keep every other entry.

   | App                                                                                                                | You                                                                                                                                                                                                                             | The user                                                                                                                                                                           |
   | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Claude Code                                                                                                        | `claude mcp add --scope user --transport http <name> <address>`                                                                                                                                                                 | Runs `claude mcp login <name>` in their own terminal, or `/mcp` in a new session                                                                                                   |
   | Codex                                                                                                              | `codex mcp add <name> --url <address>`, which waits until the user has approved                                                                                                                                                 | Approves                                                                                                                                                                           |
   | OpenCode                                                                                                           | `opencode mcp add --global --url <address> <name>`                                                                                                                                                                              | Runs `opencode mcp auth <name>` in their own terminal                                                                                                                              |
   | Cursor                                                                                                             | Add `"<name>": { "url": "<address>" }` under `mcpServers` in `~/.cursor/mcp.json`                                                                                                                                               | Signs in from Cursor's MCP settings                                                                                                                                                |
   | Cline                                                                                                              | Add `"<name>": { "type": "streamableHttp", "url": "<address>" }` under `mcpServers` in the file that **Configure MCP Servers** opens                                                                                            | Clicks **Authenticate**                                                                                                                                                            |
   | claude.ai, Claude mobile and Claude Desktop, with an `https` address                                               | Explain the steps                                                                                                                                                                                                               | On claude.ai in a browser, or in Claude Desktop: Settings → Connectors → **Add custom connector**. The phone app then has it too. The free Claude plan allows one custom connector |
   | Claude Desktop with an `http` address on this computer, and any app that only starts local programs; needs Node.js | Add the first settings block under [Claude Desktop](./deploy/local/README.md#claude-desktop), on Windows too, with `<name>` and `<address>`. Leave out `"--header"` and the line after it, so that `args` ends with the address | Restarts the app and approves                                                                                                                                                      |
   | Any other                                                                                                          | Look up how it adds a remote (HTTP) MCP server                                                                                                                                                                                  | Approves                                                                                                                                                                           |

   An app that has no consent page, and an app on another computer when `<address>` starts
   with `http:`, send the token in a header instead: `Authorization: Bearer <token>`. The
   user adds it, as
   [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network)
   shows.

## 7. Check and hand over

1. **Search the vault from each connected app** for something the user knows is in it. You
   do it in the app you run in, and the user does it in the others. An app that was open
   during the install, yours included, may need a new session before it can use the server.
2. **Tell the user what they have now:**
   - the setup, its address and the connected apps
   - for this computer or their own server, the install folder, and that its
     `.env` file holds the token
   - how to update, stop and change it: the
     [CLI commands](./cli/README.md#commands), each with `--dir "<install folder>"`. After
     Manual setup, that is **Updating**, **Restart** and **Stop** in the local guide. For
     Railway or Render, it is their guide
   - one thing to try first, such as asking for the open tasks in their vault
3. **Show the user what else they can set,** each in one sentence with its link, and
   offer to help. Put
   `https://github.com/aliasunder/vault-cortex/blob/main/deploy/` in front of the link:

   | Setting                                                                                                     | This computer                                         | Their own server                                       | Railway                                                 | Render                                                 |
   | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------ |
   | Other people, each with their own secret and access to the whole vault                                      | `local/README.md#sharing-a-vault-with-several-people` | `remote/README.md#sharing-a-vault-with-several-people` | `railway/README.md#sharing-a-vault-with-several-people` | `render/README.md#sharing-a-vault-with-several-people` |
   | Notes in another language, because search by meaning is made for English                                    | `local/README.md#search-in-another-language`          | `remote/README.md#search-in-another-language`          | `remote/README.md#search-in-another-language`           | `remote/README.md#search-in-another-language`          |
   | Upload links, with which an agent that runs commands saves large images and PDFs; not if the apps only read | `local/README.md#upload-links`                        | `remote/README.md#upload-links`                        | `remote/README.md#upload-links`                         | `remote/README.md#upload-links`                        |
   | **Vault configuration sync** in Obsidian's Sync settings, which tells the server where the daily notes are  | Not needed                                            | `remote/README.md#daily-notes`                         | `remote/README.md#daily-notes`                          | `remote/README.md#daily-notes`                         |
   | All settings                                                                                                | `local/README.md#configuration`                       | `remote/README.md#configuration`                       | `railway/README.md#configuration`                       | `render/README.md#configuration`                       |
