# Installing Vault Cortex for a user (guide for AI agents)

A user asked you to install Vault Cortex, a server that lets AI apps search,
read and write their Obsidian vault. It runs in one Docker container, and the
apps connect to its web address. Nothing is installed in Obsidian.

Work through the sections in order: ask, choose, install, connect, check. In this
guide, "this computer" is the one you are running on, with the user.

The details are in four other guides: [local](./deploy/local/README.md) for this
computer, [remote](./deploy/remote/README.md) for the user's own server,
[Railway](./deploy/railway/README.md) and [Render](./deploy/render/README.md). When a
step links a section, read that whole section first. Where a guide links a folder,
open the `README.md` in it.

The user can't open the relative links in this file. Give them the GitHub page, such as
`https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md`.

## Rules for the whole install

- **Say what you will do and wait for a yes** before you install software, start
  the server, send the user to pay for something, or change an app's settings or an
  existing install. One yes can cover a list of steps.
- **Keep secrets out of the conversation:** the server's token (`MCP_AUTH_TOKEN`), the
  secret of anyone who shares the vault, the Obsidian password and two-factor code, and
  the vault's encryption password. The user types each one into the page, form or prompt
  that asks for it.
- **Never run what prints a secret:** the CLI's `init` in any form but the one in
  section 3, `docker inspect`, `docker compose config`, or `printenv` in the container.
- **Never open or print `.env`,** the file with an install's settings and its token. The
  commands in this guide change it without showing the token.
- **The user runs these in their own terminal,** because they show or ask for a secret:
  `init --mode remote`, `get-sync-token`, `member add`, and a guide's **Manual setup**.
  Any other command you can't run is theirs too. Ask whether it worked and which address
  it printed, never for the whole output.
- **Don't touch an install that isn't the user's:** connect no app to it and change nothing.
- **A step failed?** Stop and say so. On this computer, read
  `npx -y vault-cortex@latest logs --dir "<install folder>"`. Elsewhere, ask the user for
  the error line in the server's log. Then use **Troubleshooting** in the guide for that
  setup.

## 1. Ask

Ask only what you can't find out yourself, and say why you ask.

1. **Which AI apps should use your vault, and on which devices?** The app decides
   where the server can run. claude.ai and the Claude mobile app connect from the
   internet, even when the user opens claude.ai on this computer.
2. **Do you have Obsidian Sync?** Ask when any app is not on this computer. A server that
   runs elsewhere gets the vault through Obsidian Sync.
3. **Do you have a server of your own, or should a hosting service run it?** Ask
   when the server will run elsewhere.
4. **May the apps change your notes, or only read them?** By default they can change
   them.
5. **May the server keep a memory folder in your vault?** By default it creates
   `About Me/` with starter notes, where the apps save what they learn about the user.
   Skip this question when the apps only read, because then no folder is created.

## 2. Choose

| Where the apps are                                       | Obsidian Sync | Setup                                                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only on this computer, such as Claude Code or Cursor     | Not needed    | [This computer](#3-this-computer)                                                                                                                                                                                           |
| claude.ai, a phone or computers elsewhere; no own server | Yes           | [One click on Railway or Render](#4-one-click-on-railway-or-render), which also serves apps on this computer                                                                                                                |
| claude.ai, a phone or computers elsewhere; an own server | Yes           | [Their own server](#5-their-own-server), which also serves apps on this computer                                                                                                                                            |
| claude.ai or a phone                                     | No            | The user picks: subscribe to [Obsidian Sync](https://obsidian.md/sync) and take a row above, or use [this computer](#3-this-computer) with an `https` address, which needs a domain and works only while the computer is on |
| On other computers in the same home                      | No            | [This computer](#3-this-computer), if it holds the vault and stays on. The other computers then work in this one vault                                                                                                      |

Before the user picks a row with Obsidian Sync, tell them what the setups cost and which
account each needs. Both are in the table under
[Remote](./README.md#remote-access-from-anywhere) in the README. Someone without a domain
who doesn't want to pay can use only the apps on this computer or in the same home. Say so.

## 3. This computer

On Windows or in WSL, read
[Windows](./deploy/local/README.md#windows-docker-desktop) first.

1. **Check what is here.**
   - `docker info`: if Docker is missing, the user installs it from
     [Docker](https://docs.docker.com/get-docker/).
   - `node --version`, 22.12 or newer: if it is missing, the user installs it from
     [Node.js](https://nodejs.org/en/download). If they don't want to, follow
     [Without Node.js](#without-nodejs) in place of steps 3 to 5.
   - `npx -y vault-cortex@latest list` shows the installs on this computer. Ask whose
     each one is and which vault it serves:
     - **The user's own, for this vault:** use it, and go to step 6. To see or change its
       settings, they run `npx vault-cortex@latest configure --dir "<its folder>"`.
     - **Any other:** leave it as it is. Add `--instance-name <new name>` and
       `--port <free port>` to `init` in step 3.
     - **None, but the user had Vault Cortex before:** run
       `docker pull ghcr.io/aliasunder/vault-cortex:latest`, or the old version starts.
2. **Find the vault:** ask, or offer to look for folders that hold `.obsidian`. The
   user confirms the folder.
3. **Create the install.** This doesn't start the server yet. Pick a new
   `<install folder>`, outside the vault and any code project, such as
   `$HOME/vault-cortex`, and put its full path in every command:

   ```bash
   npx -y vault-cortex@latest init --yes --vault-path "/path/to/vault" --dir "<install folder>" 2>&1 | node -e "console.log(require('fs').readFileSync(0,'utf8').replace(/[0-9a-f]{64}/g,'(token hidden)'))"
   ```

   The output must say `Generated MCP auth token (saved to .env)`.

4. **Apply the answers with the settings command.** It writes each `NAME=value` at its
   end into `.env` and prints the settings, without the token. Always give the user's
   timezone. Add `READONLY_MODE=true` only for reading only, and `MEMORY_ENABLED=false`
   only for no memory folder:

   ```bash
   node -e "const fs=require('fs'),[f,...sets]=process.argv.slice(1);let s=fs.readFileSync(f,'utf8');for(const x of sets){const k=x.split('=')[0],r=['','# ?'].map(p=>new RegExp('^'+p+k+'=.*','m')).find(r=>r.test(s));s=r?s.replace(r,()=>x):s+x+'\n'}fs.writeFileSync(f,s);console.log(s.match(/^(TZ|READONLY_MODE|MEMORY_ENABLED|PORT|PUBLIC_URL|BIND_ADDRESS|TRUST_PROXY_HOPS|UPLOAD_LINKS_ENABLED)=.*/gm))" "<install folder>/.env" "TZ=America/Toronto"
   ```

   Go on only when the printed timezone, `READONLY_MODE` and `MEMORY_ENABLED` are what
   the user asked for.

5. **Start the server.** Allow ten minutes for the first download:

   ```bash
   npx -y vault-cortex@latest start --dir "<install folder>"
   ```

   If the port is in use, pick a free one, such as 8001. Run the settings command with
   `"PORT=8001" "PUBLIC_URL=http://localhost:8001"`, and start again.

6. **Check it.** `start` prints the server's address, such as
   `http://localhost:8000/mcp`; for an install that was already here, `list` shows the
   port. Section 6 calls this `<address>`. Run `curl` on it with `/healthz` in place of
   `/mcp`: it answers `{"ok":true}`.
7. **Only for claude.ai or a phone:** the user sets up an `https` address for this
   computer with a tunnel or a reverse proxy, as
   [HTTPS access](./deploy/remote/README.md#https-access) shows. Run the settings command
   with `"PUBLIC_URL=<https address>" "TRUST_PROXY_HOPS=1"`, without `/mcp`, then
   `npx -y vault-cortex@latest restart --dir "<install folder>"`. `<address>` is now
   `<https address>/mcp`, for every app.
8. **Only for other computers in the same home:** follow
   [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network).
   Set `"BIND_ADDRESS=0.0.0.0"` with the settings command, and restart as in step 7.

### Without Node.js

The commands that start with `npx` or `node` don't work here, so the user does these
steps from **Manual setup**, under [Setup](./deploy/local/README.md#setup) in the local
guide:

1. Put the files in a new folder outside the vault, and fill in the two required values.
2. In `.env`, also set `TZ` to their timezone, `READONLY_MODE=true` for reading only,
   `MEMORY_ENABLED=false` for no memory folder, and `WINDOWS_MODE=true` on Windows.
3. Start it with `docker compose up -d`. The address is `http://localhost:8000/mcp`. Go on
   at step 6.

## 4. One click on Railway or Render

The user does the clicking, because the account, the payment and the passwords
are theirs. Read the whole [Railway guide](./deploy/railway/README.md) or
[Render guide](./deploy/render/README.md), then lead them through it in this order:

1. **Prerequisites,** once the user agrees to the cost. On Railway, the paid plan
   has to be active before the deploy.
2. **Deploy.** Give the user the link behind the guide's deploy button, and explain each
   field of the form it opens. They need the vault's exact name from Obsidian. They leave
   `OBSIDIAN_AUTH_TOKEN` empty, because they sign in to Obsidian later, on the server's
   setup page (step 5).
3. **Your URL and token.** The guide shows where the user finds both. Ask them for the
   address, `https://<host>` below. They copy the token, `MCP_AUTH_TOKEN`, and keep it to
   themselves: the setup page and each app ask for it.
4. **Reading only, or no memory folder?** Then the user sets `READONLY_MODE` to `true`, or
   `MEMORY_ENABLED` to `false`, before step 5, because the server creates the memory
   folder right after the sign-in. Both are where the token is: under **Variables** on
   Railway, **Environment** on Render. They deploy the change and wait until it is live.
5. **Sign in to Obsidian Sync.** The user opens the setup page, `https://<host>/setup`,
   and keeps it open until it says that the vault is ready.
6. **Check it:** `curl https://<host>/healthz` answers `{"ok":true}` once the
   vault is downloaded, which can take several minutes. `"mode":"setup"` in the answer
   means the user still has to sign in on the setup page. Section 6 calls
   `https://<host>/mcp` the `<address>`.
7. **Security:** offer the steps in that section of the guide, two-factor sign-in for the
   hosting account first.

## 5. Their own server

These steps happen on the server. Run a command yourself only in a shell on that
server that the user opened for you; otherwise give it to the user. Follow these sections
of the [remote guide](./deploy/remote/README.md) in this order:

1. **Prerequisites.** The setup command also needs Node.js 22.12 or newer; **Don't have
   Node.js installed?** under **Setup** shows how to get it.
2. **HTTPS access.** Ask whether the user has a domain, and pick an option with them: a
   Cloudflare Tunnel and a reverse proxy need one, API Gateway doesn't. Set up only that
   for now, and note its `https` address. The settings it mentions wait until step 4,
   because `.env` doesn't exist yet.
3. **Setup.** The user runs this in a terminal on the server. It asks for the `https`
   address, offers the Obsidian Sync sign-in and starts the server. In its list of
   optional settings they pick **Timezone**, **Read-only mode** to turn it on, and
   **Memory layer** to turn it off, whichever apply:

   ```bash
   npx vault-cortex@latest init --mode remote
   ```

4. **With a tunnel or a reverse proxy on that server,** the user now follows **Close port
   8000** under [Hardening](./deploy/remote/README.md#hardening-recommended) and sets
   `TRUST_PROXY_HOPS=1` in `.env`, then runs
   `npx vault-cortex@latest restart --dir "<install folder>"`. With API Gateway, skip this
   step.
5. **Check it:** `curl <https address>/healthz` answers `{"ok":true}` once the vault is
   downloaded. `"mode":"setup"` in the answer means the user still has to sign in to
   Obsidian at `<https address>/setup`. Section 6 calls `<https address>/mcp` the
   `<address>`.

## 6. Connect the AI apps

1. **Get the token to the user first,** because an app can ask for it as soon as you add
   the server. From Railway or Render, they already have it. Otherwise they open
   `<install folder>/.env` themselves and copy what follows `MCP_AUTH_TOKEN=`. On this
   computer, you can offer to put it on their clipboard. Use `pbcopy` on macOS, `clip` on
   Windows, and `wl-copy` or `xclip -selection clipboard` on Linux. The command prints
   nothing:

   ```bash
   node -e "const [f,c]=process.argv.slice(1);require('child_process').execSync(c,{input:require('fs').readFileSync(f,'utf8').match(/^MCP_AUTH_TOKEN=(.*)/m)[1].trim(),stdio:['pipe','ignore','ignore']})" "<install folder>/.env" "pbcopy"
   ```

2. **Add the server to each app,** one after the other. The server's consent page then
   opens in the user's browser, where they paste the token and approve.
   - An app's settings file can hold keys for other servers. Change it with a script that
     prints only the names of its servers, and keep every other entry.
   - `<name>` is `vault-cortex`. If an app already has a server with that name at
     `<address>`, that app is done: go on to the next one. If the name is taken by
     another address, use another name, because Codex replaces the old server without a
     word.

   | App                                                                                | You                                                                                                                                                                           | The user                                                                                                                         |
   | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
   | Claude Code                                                                        | `claude mcp add --scope user --transport http <name> <address>`                                                                                                               | Runs `claude mcp login <name>` in their own terminal, or `/mcp` in a new session                                                 |
   | Codex                                                                              | `codex mcp add <name> --url <address>`, which waits for the approval                                                                                                          | Approves                                                                                                                         |
   | OpenCode                                                                           | `opencode mcp add --global --url <address> <name>`                                                                                                                            | Runs `opencode mcp auth <name>` in their own terminal                                                                            |
   | Cursor                                                                             | Add `"<name>": { "url": "<address>" }` under `mcpServers` in `~/.cursor/mcp.json`                                                                                             | Signs in from Cursor's MCP settings                                                                                              |
   | Cline                                                                              | Add `"<name>": { "type": "streamableHttp", "url": "<address>" }` in the file that **Configure MCP Servers** opens                                                             | Clicks **Authenticate**                                                                                                          |
   | claude.ai, Claude mobile and Claude Desktop, with an `https` address               | Explain the steps                                                                                                                                                             | In a browser on claude.ai, or in Claude Desktop: Settings → Connectors → **Add custom connector**. The phone app then has it too |
   | Claude Desktop with an `http` address, and any app that only starts local programs | Add the first settings block under [Claude Desktop](./deploy/local/README.md#claude-desktop), on Windows too, with `<address>` and without `"--header"` and the line after it | Restarts the app and approves                                                                                                    |
   | Any other                                                                          | Look up how it adds a remote (HTTP) MCP server                                                                                                                                | Approves                                                                                                                         |

   Two kinds of app get no consent page: an app that doesn't support one, and an app on
   another computer when `<address>` starts with `http:`. They send the token in a header,
   `Authorization: Bearer <token>`, and the user adds it themselves.
   [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network)
   shows how.

## 7. Check and hand over

1. **Search the vault from each connected app** for something the user knows is in it. You
   do it in the app you run in, and the user does it in the others. An app that was open
   during the install may need a new session before it has the tools.
2. **Tell the user what they have now:**
   - the setup, its address and the connected apps
   - for this computer or their own server, the install folder, and that its
     `.env` file holds the token
   - how to update, stop and change it: the
     [CLI commands](./cli/README.md#commands), each with `--dir "<install folder>"`; after
     Manual setup, **Updating**, **Restart** and **Stop** in the local guide; or the
     Railway or Render guide
   - one thing to try first, such as asking for the open tasks in their vault
3. **Show the user what else they can set,** each in one sentence with its link, and
   offer to help. The links start with
   `https://github.com/aliasunder/vault-cortex/blob/main/deploy/`:

   | Setting                                                                                                     | This computer                                         | Their own server                                       | Railway or Render                                                    |
   | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
   | Other people, each with their own secret and access to the whole vault                                      | `local/README.md#sharing-a-vault-with-several-people` | `remote/README.md#sharing-a-vault-with-several-people` | `railway/` or `render/README.md#sharing-a-vault-with-several-people` |
   | Notes in another language, because search by meaning is made for English                                    | `local/README.md#search-in-another-language`          | `remote/README.md#search-in-another-language`          | `remote/README.md#search-in-another-language`                        |
   | Upload links, which let an agent that runs commands save large images and PDFs; not when the apps only read | `local/README.md#upload-links`                        | `remote/README.md#upload-links`                        | `remote/README.md#upload-links`                                      |
   | **Vault configuration sync** in Obsidian's Sync settings, which tells the server where the daily notes are  | Not needed                                            | `remote/README.md#daily-notes`                         | `remote/README.md#daily-notes`                                       |
   | All settings                                                                                                | `local/README.md#configuration`                       | `remote/README.md#configuration`                       | `railway/` or `render/README.md#configuration`                       |
