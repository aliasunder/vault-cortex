# Installing Vault Cortex for a user (guide for AI agents)

A user asked you to install Vault Cortex, a server that lets AI apps search,
read and write their Obsidian vault. It runs in one Docker container, and the
apps connect to its web address. Nothing is installed in Obsidian.

Work through the sections in order: ask, choose, install, connect, check. Read
a linked section in full before you follow its steps. Links are relative to this
file, and a link to a folder means the `README.md` in it. The user can't open a
relative link: put `https://github.com/aliasunder/vault-cortex/blob/main/` in front of
its path.

## Rules for the whole install

- **Say what you will do and wait for a yes** before you install software, start
  the server, send the user to pay for something, or change an app's settings or an
  existing install. One yes can cover a list of steps.
- **Keep secrets out of the conversation:** the server's token (`MCP_AUTH_TOKEN`),
  another person's secret, the Obsidian password and two-factor code, and the vault's
  encryption password. The user types each one into the page, form or prompt that asks for it.
- **Never run what prints a secret:** `init` without the filter in section 3,
  `docker inspect`, `docker compose config`, `printenv` in the container, a host's
  list of variables. Never open `.env`.
- **The user runs these in their own terminal:** `init --mode remote`,
  `get-sync-token`, `member add`, **Manual setup**, and any command you can't run.
  Ask whether it worked and which address it printed, never for the whole output.
- **A step failed?** Stop and say so. Read
  `npx -y vault-cortex@latest logs --dir "<install folder>"`, or ask what the host's
  log page shows, and use the guide's Troubleshooting section.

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

1. **Check** `docker info`, `node --version` (22.12 or newer) and
   `npx -y vault-cortex@latest list`. The user installs what is missing from
   [Docker](https://docs.docker.com/get-docker/) and
   [Node.js](https://nodejs.org/en/download).
   - `list` shows an install: ask which vault it serves, whether apps may change notes,
     and whether to use it. If yes, go on at step 6. The user sees and changes its
     settings with `npx vault-cortex@latest configure --dir "<its folder>"`.
   - A second vault: add `--instance-name <new name> --port <free port>` to `init` in
     step 3.
   - This computer had Vault Cortex before: run
     `docker pull ghcr.io/aliasunder/vault-cortex:latest`, or the old image starts.
   - No Node.js: the user runs **Manual setup** in the
     [local guide](./deploy/local/README.md#setup) with step 4's settings, in place
     of steps 3 to 5.
2. **Find the vault:** ask, or offer to look for folders that hold `.obsidian`. The
   user confirms the folder.
3. **Write the settings.** Pick a new `<install folder>`, outside the vault and any code
   project, such as `$HOME/vault-cortex`, and put its full path in every command. It
   worked when the output says `Generated MCP auth token (saved to .env)`:

   ```bash
   npx -y vault-cortex@latest init --yes --vault-path "/path/to/vault" --dir "<install folder>" 2>&1 | node -e "console.log(require('fs').readFileSync(0,'utf8').replace(/[0-9a-f]{64}/g,'(token hidden)'))"
   ```

4. **Apply the answers,** in the install you just made only. Set the user's own
   timezone, and leave out each other `.replace(…)` they didn't ask for. The command
   prints the settings as they are now. Go on only when they match the answers:

   ```bash
   node -e "const fs=require('fs'),f=process.argv[1],s=fs.readFileSync(f,'utf8').replace(/^#? ?TZ=.*/m,'TZ=America/Toronto').replace(/^READONLY_MODE=.*/m,'READONLY_MODE=true').replace(/^MEMORY_ENABLED=.*/m,'MEMORY_ENABLED=false');fs.writeFileSync(f,s);console.log(s.match(/^(TZ|READONLY_MODE|MEMORY_ENABLED|PORT|PUBLIC_URL)=.*/gm))" "<install folder>/.env"
   ```

5. **Start the server.** Allow ten minutes for the first download:

   ```bash
   npx -y vault-cortex@latest start --dir "<install folder>"
   ```

   If the port is in use, set `PORT=8001` and `PUBLIC_URL=http://localhost:8001` as
   in step 4, with a free port, and start again.

6. **Check it:** `start` prints the address for the apps, such as
   `http://localhost:8000/mcp`. With `/healthz` in place of `/mcp`, it answers
   `{"ok":true}`. For an install you didn't start, `list` or
   `docker ps` shows the port.
7. **For an `https` address,** the user sets one up under
   [HTTPS access](./deploy/remote/README.md#https-access). Set `PUBLIC_URL` to it as
   in step 4, run `restart` in place of `start`, and connect every app to
   `<PUBLIC_URL>/mcp`.

## 4. One click on Railway or Render

The user does the clicking, because the account, the payment and the passwords
are theirs. Lead them through the [Railway guide](./deploy/railway/README.md) or
the [Render guide](./deploy/render/README.md) in this order:

1. **Prerequisites,** once the user agrees to the cost. On Railway, the paid plan
   has to be active before the deploy.
2. **Deploy.** Give the user the button's link and explain each field of the form.
   They need the vault's exact name from Obsidian, and leave `OBSIDIAN_AUTH_TOKEN`
   empty, so that step 4 applies before the vault is downloaded.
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
   questions there. Among its optional settings, they pick **Timezone**, because the
   server uses UTC until it is set, and **Read-only mode** or **Memory layer** if their
   answers differ from the default:

   ```bash
   npx vault-cortex@latest init --mode remote
   ```

4. **Close port 8000** under
   [Hardening](./deploy/remote/README.md#hardening-recommended), once a tunnel or
   reverse proxy on the same machine handles HTTPS.
5. **Check it** as in section 4, step 6, with `<PUBLIC_URL>` in place of
   `https://<host>`.

## 6. Connect the AI apps

1. **Get the token to the user first,** because Codex asks for it at once. On a
   host, they have it from section 4, step 3. Otherwise they copy it from the
   install's `.env` themselves. On this computer, you can offer to put it on their
   clipboard with this command. Use this install's folder, and `pbcopy`, `clip`,
   `wl-copy` or `xclip -selection clipboard`:

   ```bash
   node -e "const [f,c]=process.argv.slice(1);require('child_process').execSync(c,{input:require('fs').readFileSync(f,'utf8').match(/^MCP_AUTH_TOKEN=(.*)/m)[1].trim(),stdio:['pipe','ignore','ignore']})" "<install folder>/.env" "pbcopy"
   ```

2. **Add the address to each app** as a remote (HTTP) MCP server. A consent page
   opens, and the user pastes the token there.
   - A settings file can hold keys for other servers: change it with commands that
     don't show it, and keep every entry.
   - `<name>` below is `vault-cortex`. If the app already has a server with that name at
     this address, it is connected: go to section 7. At another address, use another
     name in the commands or the settings entry, because Codex replaces the old server
     without a word.

   | App                                                                        | You                                                                                                                                       | The user                                                                                                                         |
   | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
   | Claude Code                                                                | `claude mcp add --scope user --transport http <name> <address>`                                                                           | `claude mcp login <name>` in their own terminal, or `/mcp` in a new session                                                      |
   | Codex                                                                      | `codex mcp add <name> --url <address>`                                                                                                    | Approves                                                                                                                         |
   | OpenCode                                                                   | `opencode mcp add --global --url <address> <name>`                                                                                        | `opencode mcp auth <name>` in their own terminal                                                                                 |
   | claude.ai, Claude mobile, Claude Desktop                                   | Explain the steps                                                                                                                         | On claude.ai or in Claude Desktop: Settings → Connectors → **Add custom connector**, `https` only. The phone app then has it too |
   | Claude Desktop on this computer, or an app that only starts local programs | The first settings block in the [local guide](./deploy/local/README.md#claude-desktop), with `args` ending at the address, on Windows too | Restarts it and approves                                                                                                         |
   | Cline                                                                      | An entry with `"type": "streamableHttp"` and `"url"`                                                                                      | **Authenticate**                                                                                                                 |
   | Cursor and any other                                                       | Its own way to add a remote server                                                                                                        | Approves                                                                                                                         |

   An app without a consent page, or on another computer while the address is
   `http`, sends the token as an `Authorization: Bearer` header, which the user
   pastes in.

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
3. **Show the user what else they can set,** even if they ask nothing. Name each of
   these in a sentence, with its link, and offer to help with it:
   - **Other people** (`#sharing-a-vault-with-several-people`): each person signs in
     with their own secret, and each has full access to the vault.
   - **Notes in another language** (`#search-in-another-language`): search by meaning is
     made for English until they set another model.
   - **Upload links** (`#upload-links`): an agent that can run commands saves large
     images, PDFs and text files to the vault. Leave this out when the apps only read.
   - **Daily notes** (`#daily-notes`), when the server runs elsewhere: it uses the
     user's own folder and date format once **Core plugin settings** is on in Obsidian,
     under Settings → Sync → **Vault configuration sync**.
   - **All settings** (`#configuration`): for example, which tools the apps get, and
     which folders nothing can be deleted or moved from.

   Each link is `https://github.com/aliasunder/vault-cortex/blob/main/deploy/<guide>/README.md`
   and the part in brackets. `<guide>` is the one for their setup: `local`, `remote`,
   `railway` or `render`. The Railway and Render guides have only other people and a
   short list of settings, so link the rest, and all settings too, in `remote`. Where
   it says `.env`, the user sets a variable as in section 4, step 4.
