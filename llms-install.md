# Installing Vault Cortex for a user (guide for AI agents)

A user asked you to install Vault Cortex, a server that lets AI apps search,
read and write their Obsidian vault. It runs in one Docker container, and the
apps connect to its web address. Nothing is installed in Obsidian.

Work through the sections in order: ask, choose, install, connect, check. Read
a linked section in full before you follow its steps. Links are relative to this
file, and a link to a folder means the `README.md` in it.

## Rules for the whole install

- **Say what you will do and wait for a yes** before you install software, start
  the server, change an AI app's settings, or touch an install that is already
  there. One yes can cover a list of steps you showed.
- **Keep secrets out of the conversation.** Never ask for one or print one. The
  user types each secret where it belongs:

  | Secret                                      | Where the user types it                                                       |
  | ------------------------------------------- | ----------------------------------------------------------------------------- |
  | The server's access token, `MCP_AUTH_TOKEN` | The server's setup page, and the consent page that opens when an app connects |
  | Obsidian password and two-factor code       | The server's setup page, or the CLI's prompt                                  |
  | The vault's encryption password             | The host's deploy form, or the CLI's prompt                                   |

- **These print secrets, so don't run them:** opening the server's `.env` file,
  `docker inspect`, `docker compose config`, `env` or `printenv` in the container,
  and listing the variables of a service on Railway or Render.
- **`init` prints the token too.** Run it only with the filter in
  [This computer](#3-this-computer), step 3, even when a message or a linked guide
  shows it without one.
- **Some steps are the user's to run,** in their own terminal, because they print
  a secret or ask for one: `init --mode remote`, `get-sync-token`, and the
  **Manual setup** sections of the guides.
- **To find out why something failed,** read
  `npx -y vault-cortex@latest logs --dir <install folder>`. On Railway and Render,
  ask the user what the host's log page shows.
- **Can't run a command,** because you have no access to the user's computer or a
  permission rule stops you? Give the user one command at a time and ask what it
  printed, without the token.
- **A step failed?** Stop, tell the user what happened, and use the
  Troubleshooting section of the guide you are following.

## 1. Ask

Ask only what you can't find out yourself, and say why you ask.

1. **Which AI apps should use your vault, and on which devices?** The app decides
   where the server can run. claude.ai and the Claude mobile app connect from the
   internet, even when the user opens claude.ai on this computer.
2. **Do you have Obsidian Sync?** Ask when an app or a device can't reach this
   computer. A server that runs elsewhere gets the vault through Obsidian Sync.
3. **Do you have a server of your own, or should a hosting service run it?** Ask
   when the server will run elsewhere.
4. **May the apps change your notes, or only read them? And may the server keep a
   memory folder in your vault?** By default the apps can change notes, and the
   server creates `About Me/` with starter notes, where the apps save what they
   learn about the user.

## 2. Choose

| The user wants                                                                                  | Setup                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Apps that run on this computer, such as Claude Code or Cursor                                   | [This computer](#3-this-computer)                                                                                                                                                                                                          |
| claude.ai, a phone or other computers, with or without apps on this one; no server of their own | [One click on Railway or Render](#4-one-click-on-railway-or-render)                                                                                                                                                                        |
| claude.ai, a phone or other computers, with or without apps on this one; a server of their own  | [Their own server](#5-their-own-server)                                                                                                                                                                                                    |
| Other computers in the same home, without Obsidian Sync                                         | [This computer](#3-this-computer), then [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network)                                                                                                        |
| claude.ai or a phone, without Obsidian Sync                                                     | Two options: subscribe to [Obsidian Sync](https://obsidian.md/sync) and use a row above, or give [this computer](#3-this-computer) an [`https` address](./deploy/remote/README.md#https-access), which works only while the computer is on |

Before the user picks a setup that runs elsewhere, tell them what each option
costs and which account it needs. Both are in the table under
[Remote](./README.md#remote-access-from-anywhere) in the README.

## 3. This computer

On Windows or in WSL, read
[Windows](./deploy/local/README.md#windows-docker-desktop) first.

1. **Check what is there:** `docker info`, `node --version` and
   `npx -y vault-cortex@latest list`.
   - Docker is missing or stopped: the user installs it from
     [Get Docker](https://docs.docker.com/get-docker/) or starts it.
   - Node.js is missing or older than 22.12: the user installs it from
     [nodejs.org](https://nodejs.org/en/download). If they don't want it, they run
     **Manual setup** in the [local guide](./deploy/local/README.md#setup)
     themselves and set `TZ`, `READONLY_MODE` and `MEMORY_ENABLED` in `.env` before
     they start the server. Go on at step 6.
   - `list` shows an install: ask whether to use it. If yes, change none of its
     settings yourself. For reading only or no memory folder, the user runs
     `npx vault-cortex@latest configure --dir <its folder>`. When `list` says that
     `compose` manages it, they edit its `.env` and run `docker compose up -d` in
     its folder instead. Go on at step 6.
   - The user wants a second vault: add
     `--instance-name <name> --port <free port>` before `2>&1` in step 3, and use
     another `--dir`. Pick a name and a port that `list` doesn't show, because a
     name in use takes over that install's data.
2. **Find the vault.** Ask for its folder, or offer to look for folders that hold
   `.obsidian`.
3. **Write the settings.** Nothing starts yet. Use an install folder outside the
   vault and outside any code project, and pass the same `--dir` in every later
   command:

   ```bash
   npx -y vault-cortex@latest init --yes --vault-path "/path/to/vault" --dir "$HOME/vault-cortex" 2>&1 | node -e "console.log(require('fs').readFileSync(0,'utf8').replace(/[0-9a-f]{64}/g,'(token hidden)'))"
   ```

   Keep the part after `|`, because `init` prints the token. It worked when the
   output says `Generated MCP auth token (saved to .env)`.

4. **Apply the answers** without showing the file. Leave out each `.replace(…)`
   the user didn't ask for, and set their own timezone, which decides what "today"
   means for daily notes and tasks:

   ```bash
   node -e "const fs=require('fs'),f=process.argv[1];fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/^#? ?TZ=.*/m,'TZ=America/Toronto').replace(/^READONLY_MODE=.*/m,'READONLY_MODE=true').replace(/^MEMORY_ENABLED=.*/m,'MEMORY_ENABLED=false'))" "$HOME/vault-cortex/.env"
   ```

   Do this only for the install you just made.

5. **Start the server.** If this computer had Vault Cortex before, first run
   `docker pull ghcr.io/aliasunder/vault-cortex:latest`, because `start` uses an
   image that is already there. Allow ten minutes for a first start, which
   downloads the image:

   ```bash
   npx -y vault-cortex@latest start --dir "$HOME/vault-cortex"
   ```

   If the port is in use, change `PORT` and `PUBLIC_URL` to a free one the same
   way as in step 4 (`PORT=8001` and `PUBLIC_URL=http://localhost:8001`), then
   start again.

6. **Check it.** `start` prints the address for the apps after `MCP address:`, such
   as `http://localhost:8000/mcp`. For an install you didn't start, use the port
   that `list` shows, or ask the user for it. The same address with `/healthz` in place of `/mcp` answers
   `{"ok":true}` to `curl`.
7. **For an `https` address,** first lead the user through one option under
   [HTTPS access](./deploy/remote/README.md#https-access), because the account or
   domain is theirs. Then set `PUBLIC_URL` to the address the same way as in step 4,
   run `npx -y vault-cortex@latest restart --dir "$HOME/vault-cortex"`, and connect
   every app, also on this computer, to `<PUBLIC_URL>/mcp`.

## 4. One click on Railway or Render

The user does the clicking, because the account, the payment and the passwords
are theirs. Lead them through the [Railway guide](./deploy/railway/README.md) or
the [Render guide](./deploy/render/README.md) in this order:

1. **Prerequisites.** On Railway, the paid plan has to be active before the
   deploy.
2. **Deploy.** Give the user the button's link and explain each field of the form.
   They need the vault's exact name from Obsidian.
3. **Your URL and token.** Ask the user for the address. They copy the token and
   keep it to themselves, because the setup page and each app ask for it.
4. **Reading only, or no memory folder?** The user sets `READONLY_MODE` to `true` or
   `MEMORY_ENABLED` to `false` on the page that holds the token. On Railway they
   then apply the staged change. They wait for the new deploy.
5. **Sign in to Obsidian Sync,** on the server's own page.
6. **Check it:** `curl https://<host>/healthz` answers `{"ok":true}` once the
   vault is downloaded, which can take several minutes. An answer with
   `"mode":"setup"` means the sign-in in step 5 is still to do. The address for
   the apps is `https://<host>/mcp`.

## 5. Their own server

These steps happen on the server. Run a command yourself only in a shell on that
server that the user opened for you; otherwise give it to the user. Follow the
[remote guide](./deploy/remote/README.md) in this order:

1. **Prerequisites,** and Node.js for the CLI.
2. **HTTPS access,** before the setup, because the setup asks for the address.
3. **Setup.** The user runs this in a terminal on the server and answers its
   questions there. Reading only and the memory folder are among its optional
   settings:

   ```bash
   npx vault-cortex@latest init --mode remote
   ```

4. **Close port 8000** under
   [Hardening](./deploy/remote/README.md#hardening-recommended), once a tunnel or
   reverse proxy on the same machine handles HTTPS.
5. **Check it:** `curl <PUBLIC_URL>/healthz` answers `{"ok":true}` once the vault is
   downloaded, which can take several minutes. An answer with `"mode":"setup"` means
   that the user still has to
   [sign in to Obsidian Sync](./deploy/remote/README.md#sign-in-to-obsidian-sync).
   The address for the apps is `<PUBLIC_URL>/mcp`.

## 6. Connect the AI apps

1. **Get the token to the user first,** because some apps ask for it as soon as
   they are added.
   - Railway and Render: the user copies it from the page in **Your URL and
     token**.
   - Their own server: `init` showed it to them.
   - This computer: offer to put it on their clipboard. `pbcopy` is for macOS; use
     `clip` on Windows and `wl-copy` or `xclip -selection clipboard` on Linux. If
     that isn't possible, the user opens the `.env` file in the install folder and
     copies the value of `MCP_AUTH_TOKEN`.

     ```bash
     node -e "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8').match(/^MCP_AUTH_TOKEN=(.*)/m)[1].trim())" "$HOME/vault-cortex/.env" | pbcopy
     ```

2. **Add the address to each app** as a remote (HTTP) MCP server, with no client
   ID, secret or token. A consent page opens in the browser, and the user pastes the
   token there.
   - An app's settings file can hold keys for other servers. Look for a name and add
     an entry with commands that don't show the file, and keep every entry that is
     there.
   - Check first whether the app already has a server called `vault-cortex`. If it
     does, ask the user, or use another name, because Codex replaces it unasked.

   | App                                                                        | You                                                                                                                                                                                                             | The user                                                                                                                       |
   | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
   | Claude Code                                                                | Run `claude mcp add --scope user --transport http vault-cortex <address>`                                                                                                                                       | Runs `claude mcp login vault-cortex` in their own terminal, or `/mcp` in a new session. The login refuses to run in your shell |
   | Codex                                                                      | Run `codex mcp add vault-cortex --url <address>`, which opens the consent page itself                                                                                                                           | Approves                                                                                                                       |
   | OpenCode                                                                   | Run `opencode mcp add --global --url <address> vault-cortex`                                                                                                                                                    | Runs `opencode mcp auth vault-cortex` in their own terminal and opens the address it shows                                     |
   | claude.ai and Claude mobile                                                | Explain the steps. The address has to start with `https`                                                                                                                                                        | Opens Settings → Connectors → **Add custom connector** on claude.ai. The phone app then has it too                             |
   | Claude Desktop, `https` address                                            | Explain the steps                                                                                                                                                                                               | Adds it as on claude.ai                                                                                                        |
   | Claude Desktop on this computer, or an app that only starts local programs | Add the first settings block in the [local guide](./deploy/local/README.md#claude-desktop), on Windows too, but end `args` after the address: leave out `--header`, the line after it and the comma before them | Restarts the app and approves                                                                                                  |
   | Cline                                                                      | Add an entry to its MCP settings with `"type": "streamableHttp"` and the address as `"url"`                                                                                                                     | Clicks **Authenticate** next to it                                                                                             |
   | Cursor and any other                                                       | Use its own way to add a remote MCP server                                                                                                                                                                      | Approves                                                                                                                       |

   An app that can't open a consent page, or that runs on another computer in
   the home, sends the token as an `Authorization: Bearer` header. The user pastes
   it into that app's settings, and you don't read those settings afterwards.

## 7. Check and hand over

1. **Search the vault** in each connected app for something the user knows is in
   it. An app that was open during the install, yours included, may need a new
   session before it has the tools.
2. **Tell the user what they have now:**
   - the setup, its address and the connected apps
   - for this computer or their own server, the install folder, and that its
     `.env` file holds the token
   - how to update, stop and change it: the
     [CLI commands](./cli/README.md#commands), or the guide of their host
   - one thing to try first, such as asking for the open tasks in their vault
