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

  | Secret                                      | Where the user types it                           |
  | ------------------------------------------- | ------------------------------------------------- |
  | The server's access token, `MCP_AUTH_TOKEN` | The approval page that opens when an app connects |
  | Obsidian password and two-factor code       | The server's setup page, or the CLI's prompt      |
  | The vault's encryption password             | The host's deploy form, or the CLI's prompt       |

- **These print secrets, so don't run them:** opening the server's `.env` file,
  `docker inspect`, `docker compose config`, and `env` or `printenv` in the
  container. To find out why something failed, use
  `npx -y vault-cortex@latest logs --dir <install folder>`.
- **Some steps are the user's to run,** in their own terminal, because they print
  a secret or ask for one: `init --mode remote`, `get-sync-token`, and the
  **Manual setup** sections of the guides.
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

## 2. Choose

| The user wants                                                | Setup                                                                                                                                                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Apps that run on this computer, such as Claude Code or Cursor | [This computer](#3-this-computer)                                                                                                                                                                                                          |
| claude.ai, a phone or other computers; no server of their own | [One click on Railway or Render](#4-one-click-on-railway-or-render)                                                                                                                                                                        |
| claude.ai, a phone or other computers; a server of their own  | [Their own server](#5-their-own-server)                                                                                                                                                                                                    |
| Other computers in the same home, without Obsidian Sync       | [This computer](#3-this-computer), then [Other computers on your network](./deploy/local/README.md#other-computers-on-your-network)                                                                                                        |
| claude.ai or a phone, without Obsidian Sync                   | Two options: subscribe to [Obsidian Sync](https://obsidian.md/sync) and use a row above, or give [this computer](#3-this-computer) an [`https` address](./deploy/remote/README.md#https-access), which works only while the computer is on |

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
     [nodejs.org](https://nodejs.org/en/download), or runs **Manual setup** in the
     [local guide](./deploy/local/README.md#setup) themselves.
   - `list` shows an install: ask whether to use it. For a second vault, follow
     [Run more than one vault](./deploy/local/README.md#run-more-than-one-vault).
2. **Ask three things.**
   - Which folder is the vault? Offer to look for folders that hold `.obsidian`.
   - May the apps change notes, or only read them? They can change notes by
     default.
   - May the server keep a memory folder in the vault? By default it creates
     `About Me/` with starter notes, where AI apps save what they learn about the
     user.
3. **Write the settings.** Nothing starts yet. Use an install folder outside the
   vault and outside any code project, and pass the same `--dir` in every later
   command:

   ```bash
   npx -y vault-cortex@latest init --yes --vault-path "/path/to/vault" --dir "$HOME/vault-cortex" 2>&1 | node -e "console.log(require('fs').readFileSync(0,'utf8').replace(/[0-9a-f]{64}/g,'(token hidden)'))"
   ```

   Keep the part after `|`, because `init` prints the token. It worked when the
   output says `Generated MCP auth token (saved to .env)`.

4. **Apply the answers** without showing the file. Leave out each `.replace(…)`
   the user doesn't need, and set their own timezone, which decides what "today"
   means for daily notes and tasks:

   ```bash
   node -e "const fs=require('fs'),f=process.argv[1];fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/^#? ?TZ=.*/m,'TZ=America/Toronto').replace(/^READONLY_MODE=.*/m,'READONLY_MODE=true').replace(/^MEMORY_ENABLED=.*/m,'MEMORY_ENABLED=false'))" "$HOME/vault-cortex/.env"
   ```

   Do this only for the install you just made. An older install's settings are
   the user's to change, with `npx vault-cortex@latest configure`.

5. **Start the server.** Allow ten minutes, because the first start downloads the
   image:

   ```bash
   npx -y vault-cortex@latest start --dir "$HOME/vault-cortex"
   ```

   If the port is in use, change `PORT` and `PUBLIC_URL` to a free one the same
   way as in step 4 (`PORT=8001` and `PUBLIC_URL=http://localhost:8001`), then
   start again.

6. **Check it:** `curl http://localhost:8000/healthz` answers `{"ok":true}`. The
   address for the apps is `http://localhost:8000/mcp`.

## 4. One click on Railway or Render

The user does the clicking, because the account, the payment and the passwords
are theirs. Lead them through the [Railway guide](./deploy/railway/README.md) or
the [Render guide](./deploy/render/README.md) in this order:

1. **Prerequisites.** On Railway, the paid plan has to be active before the
   deploy.
2. **Deploy.** Give the user the button's link and explain each field of the form.
   They need the vault's exact name from Obsidian.
3. **Your URL and token.** Ask the user for the address. The token stays with
   them.
4. **Sign in to Obsidian Sync,** on the server's own page.
5. **Check it:** `curl https://<host>/healthz` answers `{"ok":true}` once the
   vault is downloaded, which can take several minutes. An answer with
   `"mode":"setup"` means the sign-in in step 4 is still to do. The address for
   the apps is `https://<host>/mcp`.

## 5. Their own server

Follow the [remote guide](./deploy/remote/README.md) in this order:

1. **Prerequisites,** and Node.js for the CLI.
2. **HTTPS access,** before the setup, because the setup asks for the address.
3. **Setup.** The user runs this in a terminal on the server and answers its
   questions there:

   ```bash
   npx vault-cortex@latest init --mode remote
   ```

4. **Close port 8000** under
   [Hardening](./deploy/remote/README.md#hardening-recommended), once a tunnel or
   reverse proxy on the same machine handles HTTPS.
5. **Check it:** `curl <PUBLIC_URL>/healthz` answers `{"ok":true}`. The address
   for the apps is `<PUBLIC_URL>/mcp`.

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
   ID, secret or token. An approval page opens in the browser, and the user pastes
   the token there.

   | App                             | You                                                                                                                            | The user                                                                                                                       |
   | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
   | Claude Code                     | Run `claude mcp add --scope user --transport http vault-cortex <address>`                                                      | Runs `claude mcp login vault-cortex` in their own terminal, or `/mcp` in a new session. The login refuses to run in your shell |
   | Codex                           | Run `codex mcp add vault-cortex --url <address>`, which opens the approval page itself                                         | Approves                                                                                                                       |
   | OpenCode                        | Run `opencode mcp add --global --url <address> vault-cortex`                                                                   | Runs `opencode mcp auth vault-cortex` in their own terminal and opens the address it shows                                     |
   | claude.ai and Claude mobile     | Explain the steps. The address has to start with `https`                                                                       | Opens Settings → Connectors → **Add custom connector** on claude.ai. The phone app then has it too                             |
   | Claude Desktop, `https` address | Explain the steps                                                                                                              | Adds it as on claude.ai                                                                                                        |
   | Claude Desktop, this computer   | Add the [settings in the local guide](./deploy/local/README.md#claude-desktop), but leave out `--header` and the line after it | Restarts Claude Desktop and approves                                                                                           |
   | Cline                           | Add an entry to its MCP settings with `"type": "streamableHttp"` and the address as `"url"`                                    | Clicks **Authenticate** next to it                                                                                             |
   | Any other                       | Use its own way to add a remote MCP server                                                                                     | Approves                                                                                                                       |

   An app that can't open an approval page, or that runs on another computer in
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
