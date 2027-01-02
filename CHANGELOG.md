# Changelog

## [1.14.0] — 2027-01-02

### Refactoring

- Import.meta.main for entry points, and one repeating-run helper for the two daily schedules (#1080)

### Documentation

- Version history in the project's descriptions, README list without Guided workflows (#1079)

### Maintenance

- **docs:** Plain wording for one ARCHITECTURE.md lead and one config comment (#1078)

## [1.13.3] — 2027-01-02

### Features

- Earlier versions of notes, listed, read and put back (#1053)

### Bug Fixes

- **tools:** The way back to an earlier version in every tool that replaces or removes text (#1076)

### Documentation

- **agents:** File list with the trigger first, and five rules that match the code (#1063)

### CI / Infrastructure

- PR-title check without cancelled runs, embedding tests on lockfile changes (#1072)

### Maintenance

- **deps:** Transformers 4.4.0 and unpdf 3.1.1, with the server's own PDF page limit (#1074)
- **deps:** Bump the github-actions group across 1 directory with 2 updates (#1068)
- **deps:** Bump the cli group across 2 directories with 1 update (#1069)

## [1.13.2] — 2027-01-01

### Bug Fixes

- **docker:** Local image start on a new, empty vault volume (#1052)
- **search:** 60-second limit on how long a search waits behind others (#1065)
- **search:** Vector tables that stay small as notes are edited (#1064)

### Performance

- **search:** Faster keyword search in vaults with large notes (#1066)

### Documentation

- **agents:** Shorter AGENTS.md, with the list of files that track features in CONTRIBUTING (#1062)

## [1.13.1] — 2026-12-31

### Bug Fixes

- **files:** Links to the server's own folders are not followed (#1047)
- Properties block splitting (#1051)

### Performance

- **search:** Restarts that answer in seconds, with unchanged files read again in the background (#1023)

## [1.13.0] — 2026-12-30

### Features

- **tools:** Vault-wide rename of a tag and its nested tags (#1015)
- **cli:** Help command, and an error that names a mistyped command (#1041)

### Bug Fixes

- **docker:** Program files owned by root, and no setuid programs from Debian (#1046)
- **deploy:** Compose files that pass new settings to the container (#1042)

### Documentation

- **roadmap:** Limits on what an agent may write, and a way back for changed notes (#1044)
- Agent install guide on the CLI's own token commands (#1040)

### CI / Infrastructure

- Upgrade check that every release leaves a vault unchanged (#1045)

## [1.12.0] — 2026-12-29

### Features

- **cli:** Secrets shown to a person, never to an AI agent or a script (#1032)
- **oauth:** A clearer Signed-in apps page, with the apps grouped by who approved them (#1038)
- **tools:** Notes and daily notes from the vault's templates (#1009)

### Bug Fixes

- **oauth:** Readable placeholder text in the token fields (#1037)
- **oauth:** Approval page that opens at the app's name and waits again after an early press (#1033)

### Documentation

- "On your terms" ordered by what readers ask first, and guide sections on limiting the agent to part of a vault (#1035)
- README intro and DeepWiki config that name targeted edits, topic search and the agent-led install (#1034)

## [1.11.1] — 2026-12-28

### Features

- **oauth:** Content policy that lets the sign-in and setup pages run only the server's own script (#1030)

### Documentation

- Clearer Tailscale steps and wording in the agent install guide (#1031)
- Install guide that an AI agent leads, with one line to paste in the README and deploy guides (#1025)

## [1.11.0] — 2026-12-27

### Features

- **oauth:** Four more protective response headers for the sign-in and setup pages (#1028)
- **oauth:** Page that lists signed-in apps, signs them out and makes a secret for a new person (#1012)

### Bug Fixes

- **oauth:** A brief wait for approval buttons (#1027)
- **oauth:** Phone-sized controls and clearer words on the approval page, and a page for a sign-in address copied only in part (#1024)
- **setup:** No false error on the browser setup page after a setup that worked (#1022)
- **oauth:** Sign-in approval with the Enter key on the consent page (#1019)

### Documentation

- Note on who can sign everyone out, in the deploy guides and SECURITY.md (#1026)

## [1.10.1] — 2026-12-27

### Features

- **search:** Commit pin for a custom embedding model or reranker (#1008)
- **tools:** Character checks for new note, file and folder names (#984)

### Bug Fixes

- **links:** Links around images, in Templater expressions and to names with a lone ] in moves and backlinks (#1014)
- **properties:** Tag and alias updates on a note that spells the key Tags or Aliases (#1006)
- **daily-notes:** Error for date formats with the week tokens ww, gg, gggg, GG or GGGG (#1005)
- **mcp:** The server's real version in place of 1.0.0, and a version label on released images (#1011)
- **links:** Canvas group background images in backlinks, outgoing links and moves (#1002)
- **search:** Tags property shown in results when Obsidian does not accept one of its entries (#1001)
- **links:** Links to a name several files share reach the file Obsidian reaches (#998)

### Documentation

- Per-device secrets, a read-only second install, and vulnerability reporting first in SECURITY.md (#1007)

### CI / Infrastructure

- Bump umm-actually to v1.0.0 (#1020)

## [1.10.0] — 2026-12-26

### Features

- **tools:** Backlinks for images, PDFs and every other vault file (#979)
- **tools:** Outline reads limited by heading level and heading prefix (#988)
- **tools:** Topic search over tasks and tags (#981)

### Bug Fixes

- **search:** Created dates with a space before the time, and unusable title, type and created values shown in results (#987)
- **tools:** Refusal of section edits that would hide a heading below them (#996)
- **memory:** Refusal of a delete when the entry's code or comment holds another entry (#997)
- **search:** Names with underscores whole in embedded text and snippets (#994)
- **search:** A slow vault_search no longer holds up other requests (#983)
- **oauth:** Total bound on held consent requests (#978)
- **links:** Broken links to files with accented or other-case names (#977)
- **tools:** Refusal of memory and task writes that would land inside a code block, and shorter error lists (#980)
- **parser:** No false headings above an empty bullet or inside a formula (#986)
- **parser:** Callout parser reads any note in linear time (#973)

### Refactoring

- Module headers that name each parser module's whole job (#967)

### Documentation

- Deploy guide fixes for steps a self-hoster could not act on (#976)

### CI / Infrastructure

- **release:** Fixed formatter version, verified registry publisher and no stored token (#985)

### Build

- **docker:** Native compile stage for multi-architecture images (#964)

### Maintenance

- **lint:** Type casts are errors in tests, and the 60 existing ones are removed or justified (#974)
- **deps:** Bump the production group across 1 directory with 4 updates (#991)
- **deps:** Bump node from `d1bc497` to `a74d637` (#990)
- **deps:** Bump the github-actions group with 3 updates (#992)
- **lint:** Ignores read from .gitignore and non-null assertions as errors in tests (#965)

## [1.9.1] — 2026-12-25

### Features

- **cli:** Member commands to add, remove and list the people who share a vault (#947)

### Bug Fixes

- **search:** Bounds check on the page a long PDF's index read goes on from (#963)
- **cli:** Refusal of Docker Compose installs by start, restart, upgrade and configure (#961)

## [1.9.0] — 2026-12-23

### Features

- **search:** Configurable reranker model (#960)
- **search:** Long PDFs searched to 2,000 pages or 4 MiB of text (#957)

### Bug Fixes

- **remote:** Read-only server in the one-way Sync modes (#959)
- **oauth:** A share of the sign-in limit for other sites' pages (#956)
- Quiet connections kept open longer than the proxy's (#958)

## [1.8.2] — 2026-12-23

### Maintenance

- **deps:** Bump domutils from 4.0.2 to 4.1.2 (#955)

## [1.8.1] — 2026-12-23

### Features

- PROXY_MAX_BODY_BYTES as a setting any self-hoster can set (#953)
- **deploy:** Upload links switch in the Render Blueprint (#952)
- **cli:** Upload links in the init and configure settings (#950)
- Upload links that state the proxy's body limit (PROXY_MAX_BODY_BYTES) (#948)

### Documentation

- **roadmap:** Drop the shipped file-writes entry from Planned (#954)
- Image, PDF and upload saves in the README's Files pillar and the Railway template (#949)

## [1.8.0] — 2026-12-23

### Features

- One-time upload links for files too large for base64 (#940)
- Image and PDF writes through vault_write_file (#939)
- **cli:** A list command for the installs on a machine (#945)

## [1.7.4] — 2026-12-21

### Features

- **cli:** Vault picker and encryption password check in remote init (#944)

### Bug Fixes

- Image fitting and raw PDF page rendering in the bounded PDF child (#942)
- **cli:** Start, restart and upgrade reports for setup mode, a refused user, a restart loop and a taken port (#938)
- **cli:** Pasted vault paths and WINDOWS_MODE on Windows for local init (#936)

### Refactoring

- **oauth:** A sign-in's approval names both approvers (#943)
- Request code in src/vault-mcp/http/ and lint rules for where each kind of file goes (#937)

## [1.7.3] — 2026-12-19

### Bug Fixes

- Server start check for a missing or file VAULT_PATH (#935)
- Compose and registry installs refuse a missing vault folder (#934)
- **cli:** Start check and --mount for a missing local vault folder (#933)
- **cli:** Container log rotation for local installs (#931)

### Refactoring

- **oauth:** Oauth-provider.ts split into apps/ and sign-ins/ (#923)

### CI / Infrastructure

- **release:** Server release notes without a breaking line for CLI-only commits (#932)
- Node 26 CLI smoke check required (#930)

## [1.7.2] — 2026-12-19

### Bug Fixes

- **memory:** Section refusals that name a heading missing "(newest first)" (#920)
- **search:** Body tags and PDF text kept when a parse is slow or the server is busy (#924)
- **search:** Small-limit searches ranked like a limit-5 search (#925)

### Maintenance

- **deps:** Bump the github-actions group with 2 updates (#927)
- **deps:** Bump the production group across 1 directory with 3 updates (#928)

## [1.7.1] — 2026-12-17

### Features

- SVG search by labels, titles and descriptions (#921)

### Bug Fixes

- **deps:** Semver 7.8.6 in the Sync CLI's lockfile, for CVE-2026-137201 (#926)

### Documentation

- **agents:** Env var update checklist moves to CONTRIBUTING.md (#922)

## [1.7.0] — 2026-12-17

### Features

- MCP 2026-07-28 beside the 2025 protocol (#919)
- **oauth:** Sign-in with a Client ID Metadata Document beside registration (#915)

### Bug Fixes

- **oauth:** A visible answer to Approve on the sign-in page (#916)

## [1.6.0] — 2026-12-14

### Features

- **oauth:** Server issuer (`iss`) on the sign-in redirect (#913)

### Bug Fixes

- Working setup steps for other computers without https (#909)

### Refactoring

- Server token from Parameter Store in the Lambda authorizer (#912)
- Server on the MCP SDK's v2 packages (#914)
- **oauth:** Own sign-in endpoints in place of the MCP SDK's (#908)

### Build

- Node 26 for the server and both Docker images (#907)

## [1.5.0] — 2026-12-11

### Features

- **oauth:** Member secrets and a default author property (#899)

### Bug Fixes

- **vault:** Exclusive note create, and a fallback when a disk refuses hard links (#901)

### Documentation

- **agents:** Shorter project summary in AGENTS.md (#902)

### Maintenance

- **deps:** Bump the production group across 1 directory with 2 updates (#903)
- **deps:** Bump actions/setup-node from 7.1.0 to 7.2.0 in the github-actions group (#904)

## [1.4.1] — 2026-12-10

### Features

- **search:** Keyword search reaches the first 4 MiB of a file's text (#900)

### Bug Fixes

- Forwarded read from its trusted trailing elements, and the CDN row named for API Gateway (#897)

### Performance

- **search:** A 200-candidate scoring window for memory recall (#898)

## [1.4.0] — 2026-12-09

### Features

- **search:** Configurable embedding model (#886)
- Client address from a CDN-written header (TRUST_CDN_CLIENT_IP_HEADER) (#896)

### Bug Fixes

- Case-only renames that keep the note or file on every synced device (#891)
- **parser:** Obsidian's own rule for %% comments, so an inline comment no longer hides the rest of a note (#892)

## [1.3.1] — 2026-12-09

### Bug Fixes

- **properties:** Comments and number forms kept by task edits, property updates and moves (#894)
- **remote:** Download of synced files lost from the vault volume, instead of their deletion on every device (#890)
- **files:** Remedies in the file tools' error entries when the tool they name is disabled (#887)

### Refactoring

- **cli:** One copy of the settings, deps and lint rules the commands repeated (#889)

### Documentation

- **agents:** Tighter AGENTS.md and a refresh of its code and doc rules (#883)

### CI / Infrastructure

- **release:** Fresh Debian security fixes in every release build (#895)
- PR-title check against the release-notes types (#884)

### Maintenance

- **deploy:** Client certificates on the gateway's custom domain (#893)
- Size limit on the generated Docker Hub page (#885)

## [1.3.0] — 2026-12-08

### Features

- **files:** Move or rename a non-markdown file with `vault_move_file`, rewriting every link to it (#880)

### Bug Fixes

- **search:** Search models downloaded from pinned Hugging Face commits (#877)

### Refactoring

- Pure utils helpers available to the obsidian-markdown parsers (#876)

### Documentation

- Move the settings reference into the deploy guides and tighten the README (#854)

## [1.2.4] — 2026-12-05

### Bug Fixes

- Hidden, protected and note checks on the entry a path opens (#873)
- Backslash as a folder separator in every caller's path (#871)
- Read protected folder settings in one canonical spelling (#869)
- **remote:** Drop the undocumented CONFIG_DIR_NAME setting (#879)

### Maintenance

- **deps:** Bump aws-actions/configure-aws-credentials from 6.3.1 to 6.3.2 in the github-actions group (#875)
- **deps:** Bump node from `4d00acb` to `8307900` (#874)

### Other Changes

- Add a release-gated embedding tier for search ranking (#868)

## [1.2.3] — 2026-12-04

### Features

- **search:** Find every vault file by the words in its name (#861)
- **files:** Filter vault_list_files by a glob (#860)

## [1.2.2] — 2026-12-02

### Bug Fixes

- **links:** Read and rewrite markdown link destinations the way Obsidian does (#845)
- **remote:** Retry the Obsidian login before giving up on it (#857)
- **deps:** Bump cross-spawn to 7.1.2 and minimatch to 11.0.10 (#858)

### Documentation

- **deploy:** Name the package role the cleanup job needs (#856)

### Maintenance

- **deps:** Bump the production group across 1 directory with 3 updates (#863)
- **deps:** Bump the github-actions group with 3 updates (#864)

## [1.2.1] — 2026-11-29

### Bug Fixes

- **links:** Resolve link targets through lookups built once per path list (#844)
- **search:** Cap a note's chunks and run embedding jobs one at a time (#843)
- **search:** Return the index error when vault_search or vault_list_tags reads a damaged row (#841)

### CI / Infrastructure

- Bump umm-actually to v0.5.0 (#852)

### Maintenance

- **deps:** Bump node from `af02d57` to `4d00acb` (#851)

## [1.2.0] — 2026-11-27

### Features

- **files:** Vault_delete_file for canvases, Bases, images and other non-markdown files (#837)

### Bug Fixes

- **canvas:** Compare Canvas node ids by rank when rendering (#842)

### Documentation

- **agents:** Move the Upgrading sections to CONTRIBUTING.md (#847)

### CI / Infrastructure

- **release:** Refuse a CLI release whose notes would list nothing (#839)
- **release:** Lead CLI release notes with breaking changes (#838)

### Maintenance

- **deps:** Bump the github-actions group across 1 directory with 5 updates (#849)
- **deps:** Bump the production group across 1 directory with 3 updates (#848)
- **lint:** Enforce complexity 20 and nesting depth 4 (#836)

## [1.1.0] — 2026-11-25

### Features

- **remote:** Sync the files under "Sync all other types" by default (#834)
- **files:** Vault_write_file for canvases, Bases and other text files (#823)

## [1.0.1] — 2026-11-23

### Bug Fixes

- Refuse a NUL character in vault paths (#829)
- **mcp:** Expire idle sessions and limit how many stay open (#831)
- **links:** Skip link targets longer than any link Obsidian writes (#822)

### Refactoring

- **memory:** Take every entry span from the one entry walk (#826)
- **tools:** Render the searched file kinds from one phrase (#825)

### Documentation

- Correct five stale facts in the wiki config, DEPLOY.md, llms-install.md and ARCHITECTURE.md (#827)
- **remote:** Name BIND_ADDRESS in the Close port 8000 step (#824)
- Re-publish the Railway template on any edit to its definition table (#817)

### CI / Infrastructure

- **deploy:** Let the reference deployment publish port 8000 on loopback (#828)

### Maintenance

- Bust the release and npm badge caches (#821)

### Other Changes

- **docker:** Leave a failed remote-boot start to the run teardown and check REMOTE_IMAGE once (#832)
- **docker:** Remove each remote-boot run's containers, volumes and image (#830)

## [1.0.0] — 2026-11-20

### Features

- Name the next occurrence's block id when completing a recurring task (#808)

### Bug Fixes

- **search:** Keep each PDF's vectors through the startup rebuild (#813)
- **oauth:** Cap the stored size of a client registration at 9 KB (#814)
- Refuse paths longer than any filesystem accepts (#806)
- Keep trailing-pattern checks linear in input length (#795)

### Refactoring

- **cli:** Share one copy of each start, env, port and message rule, in lint-enforced layers (#761)

### Documentation

- **roadmap:** Drop the v1.0.0 entry from Planned (#815)
- **versioning:** Say that making a required input optional is not breaking (#816)
- Add VERSIONING.md, the compatibility policy for v1.0.0 (#812)

## [0.57.8] — 2026-11-20

### Bug Fixes

- **oauth:** Keep unauthenticated registrations from slowing or stopping the client sweep (#807)
- **tools:** List at most 30 headings in missing-heading errors (#802)
- **tools:** Match vault_list_notes globs in a worker with a 2-second limit (#801)
- Index Canvas files that start with a byte-order mark and keep the mark on file reads (#805)

### Documentation

- **contributing:** Tell Windows contributors to run ShellCheck from WSL (#804)
- Resolve contradictions in README and SECURITY.md (#797)

### Maintenance

- **deps:** Bump node from `54f84b4` to `af02d57` (#809)
- **deps:** Bump the production group across 1 directory with 3 updates (#810)

## [0.57.7] — 2026-11-20

### Bug Fixes

- **search:** Keep splitting a note for embedding proportional to its length (#799)
- **search:** Report a vault-root file's folder as an empty string (#793)
- **search:** Find notes by their aliases (#800)

### Documentation

- **env:** Say semantic search fills in after startup instead of a slow first start (#794)

### Other Changes

- **docker:** Stop the first-sync boot tests depending on stdout/stderr interleaving (#798)
- **docker:** Set /app ownership on COPY so node_modules ships once (#796)

## [0.57.6] — 2026-11-15

### Bug Fixes

- **links:** Re-resolve links when a file is added or removed (#776)
- **canvas:** Index links typed in Canvas text cards and store file cards by exact path (#775)
- **links:** Count a bare daily-note date link as a forward reference (#774)
- **links:** Resolve links that differ from their file only in letter case (#772)
- **search:** Keep lowercase and, or, not and near as search terms (#762)
- **server:** Listen on loopback by default and publish local installs on this machine only (#770)

### Maintenance

- **deps:** Bump express-rate-limit from 8.7.3 to 8.7.4 in the production group across 1 directory (#791)

## [0.57.5] — 2026-11-13

### Maintenance

- **deps:** Bump hono from 4.13.13 to 4.13.18 (#790)

### Other Changes

- Print server log lines only for failing tests (#788)
- **parsers:** Check linear growth instead of fixed wall-clock ceilings in the timing tests (#787)

## [0.57.4] — 2026-11-13

### Bug Fixes

- **tasks:** Refuse a task update whose expected description differs (#777)

### Maintenance

- **deps:** Bump @hono/node-server from 2.1.5 to 2.1.8 (#789)

## [0.57.3] — 2026-11-12

### Bug Fixes

- Keep background embedding from stalling tool calls past the gateway timeout (#757)
- Isolate PDF text extraction so one crafted PDF cannot crash the server (#755)

### CI / Infrastructure

- **dependabot:** Group GitHub Actions bumps into one weekly PR (#786)
- **dependabot:** Bump each CLI dependency's two copies in one PR (#780)

### Maintenance

- **deps:** Bump github/codeql-action/upload-sarif from 4.39.2 to 4.39.3 (#781)
- **deps:** Bump sigstore/cosign-installer from 4.1.2 to 4.1.3 (#782)
- **deps:** Bump docker/login-action from 4.7.0 to 4.8.0 (#783)
- **deps:** Bump aliasunder/umm-actually from 0.4.11 to 0.4.12 (#784)

## [0.57.2] — 2026-11-12

### Bug Fixes

- **server:** Check Origin on /mcp and rate-limit failed sign-ins for a short token (#769)
- **oauth:** Cap registration bodies at 8 KB and sweep unused registrations after an hour (#768)
- **oauth:** Show a person whose client registration is gone how to reconnect (#766)
- **oauth:** Answer malformed /authorize requests directly instead of redirecting (#765)

### Refactoring

- **parsers:** Say what each rewritten parser matches, in names and comments (#763)
- **tasks:** Split updateTask into validation, line-edit, deletion and lane stages (#760)

### Documentation

- **remote:** Keep header trust off or the port closed in each proxy recipe (#771)
- Feature-request step in CONTRIBUTING and a roadmap refresh (#759)

### Other Changes

- **deps:** Bump @clack/prompts to 1.9.0 and commander to 15.1.0 in the CLI (#779)

## [0.57.1] — 2026-11-09

### Bug Fixes

- **parsers:** Keep task, heading, link, frontmatter and canvas parsing linear (#753)
- **tasks:** Parse task dependency lists in linear time (#752)
- **server:** Parse JSON after auth, answer bad bodies with 4xx and cap daily log files (#750)
- **oauth:** Rate-limit consent form submissions (#749)

## [0.57.0] — 2026-11-08

### Features

- Read any UTF-8 file and search HTML pages and scripts (#746)

## [0.56.5] — 2026-11-07

### Bug Fixes

- **oauth:** Forbid framing of the consent and setup pages and show where approval sends access (#747)
- **oauth:** Bound the consent requests /authorize holds and rate-limit IPv6 by /56 (#745)
- **tools:** Name result extents and the search bound, and move behavior rules under a Behavior section (#744)

### Security

This release fixes two low-severity advisories:

- GHSA-4h6g-pqh8-qfpc (Low): the OAuth consent page could be shown inside another site's frame, so a hostile page could steer the owner into approving its client. The owner still had to enter the server token. Details: https://github.com/aliasunder/vault-cortex/security/advisories/GHSA-4h6g-pqh8-qfpc
- GHSA-348h-758h-5787 (Low): consent requests that were never submitted stayed in server memory until a restart. Details: https://github.com/aliasunder/vault-cortex/security/advisories/GHSA-348h-758h-5787

## [0.56.4] — 2026-11-07

### Bug Fixes

- **search:** Preserve semantic matches in filtered searches (#739)

### Maintenance

- **deps:** Bump the production group with 2 updates (#742)
- **deps:** Bump github/codeql-action/upload-sarif from 4.39.1 to 4.39.2 (#741)

### Other Changes

- **search:** Make the file-watcher tests pass on a busy Mac (#740)

## [0.56.3] — 2026-11-06

### Bug Fixes

- **tools:** Align every tool definition's shared wording, sections and retry rules (#737)

## [0.56.2] — 2026-11-03

### Bug Fixes

- **oauth:** Reject an authorization code redeemed by another client (#733)

### Refactoring

- Clarify the PDF text and asset-read code (#731)

### CI / Infrastructure

- Bump umm-actually to v0.4.11 (#734)

### Maintenance

- **deps:** Bump the production group across 1 directory with 3 updates (#727)

### Other Changes

- Make the PDF destroy-on-throw test throw inside extraction (#735)

## [0.56.1] — 2026-11-03

### Bug Fixes

- **oauth:** Keep the registrations of clients that have signed in (#730)

### Maintenance

- **deps:** Bump node from `173f125` to `54f84b4` (#726)
- **deps:** Bump tailscale/github-action from 4.3.0 to 4.4.0 (#729)

## [0.56.0] — 2026-11-03

### Features

- **search:** Count #tags written in note bodies, the way Obsidian does (#717)

### Bug Fixes

- **search:** Keep the search models on the data volume (#724)

## [0.55.5] — 2026-10-31

### Bug Fixes

- **tools:** Append at the end of a note no longer adds a blank line first (#688)

### Maintenance

- **deps:** Bump the production group across 1 directory with 3 updates (#723)
- **deps:** Bump docker/login-action from 4.6.0 to 4.7.0 (#718)
- **deps:** Bump github/codeql-action/upload-sarif from 4.39.0 to 4.39.1 (#721)
- **deps:** Bump tailscale/github-action from 4.2.0 to 4.3.0 (#722)

## [0.55.4] — 2026-10-30

### Bug Fixes

- **deps:** Bump @hono/node-server to 2.1.5 for CVE-2026-118663 (#715)
- **tools:** Shorten tool descriptions, and point Errors entries at messages that carry their remedy (#713)
- **tools:** Save through a short hidden temporary file and stop memory names ending in .md (#710)

## [0.55.3] — 2026-10-24

### Bug Fixes

- **tools:** Keep a note's properties block when an edit does not change it (#707)

### Maintenance

- **deps:** Bump fast-uri from 3.1.8 to 3.1.9 (#709)

## [0.55.2] — 2026-10-24

### Features

- **tools:** Append a remedy to every raw filesystem and index error (#701)

### Bug Fixes

- **deps:** Bump body-parser to 2.4.0 for CVE-2026-111181 (#708)

### Maintenance

- **deps:** Bump github/codeql-action/upload-sarif from 4.38.3 to 4.39.0 (#706)
- **deps:** Bump the production group with 2 updates (#704)

## [0.55.1] — 2026-10-23

### Bug Fixes

- Read properties blocks the way Obsidian does and report task lines on the written note (#700)
- **tools:** Polish eleven tool-description faults left after the caller-use sweep (#698)
- **auth:** Tighten gateway token checks and keep revoked tokens revoked (#699)
- **tools:** Cut description text a calling agent cannot act on (#697)

### CI / Infrastructure

- **release:** Remove the tag-push release workflow (#696)
- **release:** List only CLI changes in CLI release notes (#694)
- **release:** Build a queued CLI release on main's latest commit (#693)

### Maintenance

- **deps:** Bump ip-address from 10.7.2 to 10.7.4 (#703)

## [0.55.0] — 2026-10-21

### Features

- Run more than one vault-cortex install on a machine with INSTANCE_NAME (#686)

### CI / Infrastructure

- **release:** Leave contributor-only commits out of server release notes (#691)
- **release:** Stop CHANGELOG.md gaining a blank line at every release (#690)

### Maintenance

- **deps:** Bump hono from 4.13.7 to 4.13.13 (#692)

## [0.54.16] — 2026-10-20

### Features

- **tools:** Reject unknown tool parameters instead of ignoring them (#684)

### Bug Fixes

- **move:** Point Canvas file cards at a moved note's new path (#683)
- **remote:** Sync app.json by default so a blank daily-notes folder follows Obsidian's new-note folder (#682)
- **search:** Index vault changes that land while the server starts (#679)
- **tools:** Reword the edit tools' empty-line rule and correct nine tool descriptions (#678)

### Documentation

- Fix the Ask DeepWiki badge (#685)
- Update CHANGELOG.md for v0.54.15

## [0.54.15] — 2026-10-17

### Bug Fixes

- **daily-notes:** Read the vault-root and blank folder settings the way Obsidian does (#677)
- Read and edit notes with Windows line endings without a stray carriage return (#680)

### Documentation

- Update CHANGELOG.md for v0.54.14

## [0.54.14] — 2026-10-16

### Documentation

- Update CHANGELOG.md for v0.54.13

### Maintenance

- **deps:** Bump github/codeql-action/upload-sarif from 4.38.2 to 4.38.3 (#675)
- **deps-dev:** Bump the development group with 8 updates (#674)
- **deps:** Bump the production group with 4 updates (#673)
- **deps:** Bump ossf/scorecard-action from 2.4.4 to 2.5.0 (#672)
- **deps:** Bump actions/setup-node from 7.0.0 to 7.1.0 (#671)
- **deps:** Bump actions/create-github-app-token from 3.2.0 to 3.3.0 (#676)
- **tests:** Skip the permission tests as root, and remove the root-test hook (#670)

## [0.54.13] — 2026-10-11

### Bug Fixes

- Return tool errors with vault-relative paths and the server's own messages (#666)
- Say when a date filter or task date names a day the calendar lacks (#668)

### Documentation

- Update CHANGELOG.md for v0.54.12

## [0.54.12] — 2026-10-10

### Bug Fixes

- **trash:** Never sweep a note Obsidian trashed under a name the server recorded (#665)
- **search:** Compare frontmatter tags ignoring letter case and store them by Obsidian's tag rule (#667)
- **search:** Index a note whose properties block is not valid YAML from its body (#664)
- **hooks:** Install with the same Node the session's commands use (#659)
- **hooks:** Install and recover dependencies only under the install lock (#658)
- **hooks:** Stop npx-flag, npm-config and later-cd test runs as root (#657)

### Documentation

- Update CHANGELOG.md for v0.54.11

### CI / Infrastructure

- Lint the repo's shell scripts with ShellCheck in CI and pre-commit (#660)

### Maintenance

- **deps:** Bump the production group with 4 updates (#662)
- **deps:** Bump node from `8ec5d75` to `173f125` (#661)
- **deps-dev:** Bump the development group with 6 updates (#663)

## [0.54.11] — 2026-10-08

### Features

- **tools:** Add limit to vault_search_by_tag (#653)

### Bug Fixes

- **tasks:** Keep block IDs off sub-tasks on Kanban boards (#656)
- **tests:** Stop test servers when their tests end, and run a root session's tests as nobody (#654)
- **tools:** Tighten seven tool definitions (#652)
- **notes:** Refuse writes that would lose a properties block, and repair one with replace: true (#641)

### Documentation

- **agents:** List folders, not files, in the Structure tree (#651)
- Update CHANGELOG.md for v0.54.10

### Maintenance

- **hooks:** Put nvm's Node first on PATH for later commands (#655)

### Other Changes

- **memory:** Assert complete file ordering (#650)

## [0.54.10] — 2026-10-06

### Bug Fixes

- **search:** Discard obsolete embedding work and sweep orphan vectors (#644)
- **deps:** Bump proxy-addr to 2.0.8 (#647)
- **patcher:** Collapse only the blank-line gap an edit leaves (#640)
- **search:** Follow daily-note settings in orphan defaults (#642)
- **search:** Combine property values and match numeric forms (#637)

### Refactoring

- Clarify delete result and trash log names (#645)

### Documentation

- Update CHANGELOG.md for v0.54.9

### Maintenance

- **deps-dev:** Bump source-map-js from 1.2.1 to 1.2.2 (#648)

### Other Changes

- **deps:** Override katex to 0.18.2 and smol-toml to 1.9.0 (#649)
- Assert exact parameterized move errors (#646)
- Assert exact fixed error messages (#639)

## [0.54.9] — 2026-10-05

### Bug Fixes

- **tools:** Tighten 27 tool definitions and reject empty filter lists (#636)

### Documentation

- Update CHANGELOG.md for v0.54.8

## [0.54.8] — 2026-10-03

### Bug Fixes

- **config:** Read the daily-notes and Tasks-format settings on every call (#630)

### Documentation

- Bust CI badge cache (#632)
- Update CHANGELOG.md for v0.54.7

### Maintenance

- **deps-dev:** Bump the development group across 1 directory with 10 updates (#635)
- **deps:** Bump the production group with 2 updates (#633)
- **deps:** Bump github/codeql-action/upload-sarif from 4.38.1 to 4.38.2 (#634)

## [0.54.7] — 2026-10-01

### Bug Fixes

- **tools:** Clearer definitions for the lowest-scoring tools, plus a size cap (#621)
- **vault-crud:** Read a null app.json as the default, and pin the unreadable-config error end to end (#629)
- Vault_list_notes glob within folder, plus listing, move and memory-listing fixes (#622)
- **search:** Match property keys containing . or [, list properties, and boolean values in property queries (#628)
- **vault-crud:** Read the Deleted files setting on every delete (#627)

### Documentation

- Update CHANGELOG.md for v0.54.6

### CI / Infrastructure

- Bump umm-actually to v0.4.10 (#631)

### Maintenance

- **deps-dev:** Bump brace-expansion from 5.0.9 to 5.0.12 (#626)

## [0.54.6] — 2026-09-30

### Bug Fixes

- **ci:** Gate trivy-pr on CRITICAL and HIGH findings only (#625)
- **deps:** Bump fast-uri to 3.1.8 (#624)
- **hooks:** Serialize dependency installs with a kernel lock (#623)

### Documentation

- Update CHANGELOG.md for v0.54.5

## [0.54.5] — 2026-09-29

### Documentation

- Update CHANGELOG.md for v0.54.4

### Maintenance

- **deps:** Bump ip-address from 10.4.0 to 10.7.2 (#620)

## [0.54.4] — 2026-09-29

### Bug Fixes

- **remote:** Clearer advice when the first sync keeps failing (#618)
- **remote:** Never push a deletion for a file the server never downloaded (#617)

### Documentation

- **deploy:** State what SYNC_FILE_TYPES syncs by default and where text files fall (#615)
- Update CHANGELOG.md for v0.54.3

### Maintenance

- **ci:** Bump umm-actually to v0.4.9 (#619)

## [0.54.3] — 2026-09-26

### Features

- **deploy:** Protect every SST stage from sst remove (#613)

### Bug Fixes

- **deploy:** Keep SST environment outside repo (#602)

### Documentation

- **agents:** Trim AGENTS.md, correct code claims, and define unexplained terms (#612)
- Update CHANGELOG.md for v0.54.2

### Maintenance

- **deps:** Bump tailscale/github-action from 4.1.3 to 4.2.0 (#608)
- **deps-dev:** Bump the development group with 7 updates (#610)
- **deps:** Bump @huggingface/transformers from 4.2.0 to 4.3.0 in the production group (#609)
- **deps:** Bump node from `6950b66` to `8ec5d75` (#607)
- **deps:** Bump github/codeql-action/upload-sarif from 4.38.0 to 4.38.1 (#611)
- **ci:** Bump umm-actually to v0.4.8 (#606)

## [0.54.2] — 2026-09-23

### Bug Fixes

- **auth:** Challenge expired access tokens (#603)

### Documentation

- Clarify specification citation boundary (#605)
- Sync code standards into AGENTS.md (#604)
- Update CHANGELOG.md for v0.54.1

## [0.54.1] — 2026-09-21

### Features

- **memory:** Make section optional for on_or_after reads (#601)

### Documentation

- Update CHANGELOG.md for v0.54.0

## [0.54.0] — 2026-09-19

### Features

- **tasks:** Classify custom checkbox statuses from the Tasks plugin registry (#589)
- **tasks:** Integer position param + same-lane reorder (#590)
- **search:** Two-view chunking with Section paths, TOC chunks, and top-level aggregates (#597)

### Bug Fixes

- **tasks:** Align position counting with status registry exclusions (#600)
- **search:** Cap Section-line ancestor path to prevent budget floor (#598)

### Documentation

- Update CHANGELOG.md for v0.53.0

### Maintenance

- Bump umm-actually to v0.4.7 (#599)
- **deps-dev:** Bump the development group across 1 directory with 4 updates (#594)
- **deps:** Bump docker/setup-buildx-action from 4.3.0 to 4.4.0 (#596)
- **deps:** Bump aws-actions/configure-aws-credentials from 6.2.4 to 6.3.0 (#595)
- **deps:** Bump zod from 4.6.2 to 4.6.5 in the production group (#592)
- **deps:** Bump docker/build-push-action from 7.3.0 to 7.4.0 (#591)
- **deps:** Bump docker/setup-qemu-action from 4.3.0 to 4.4.0 (#593)

## [0.53.0] — 2026-09-18

### Features

- **memory:** On_or_after date filter + fence-aware entry scans + multi-line delete (#585)
- **search:** Down-weight file-content legs in RRF fusion (#584)
- **vault:** Add file metadata to note outlines (#583)

### Bug Fixes

- **search:** Resolve KNN window-boundary ties by path order; pin eval error contracts (#588)
- **search:** Deterministic tie-breaks in retrieval legs + eval harness guards (#586)

### Documentation

- Update CHANGELOG.md for v0.52.1

### Maintenance

- **lint:** Enforce declaration-guard spacing via ESLint; pin Prettier at 120 columns (#587)
- **ci:** Bump umm-actually to v0.4.6 (#581)

## [0.52.1] — 2026-09-17

### Features

- **trash:** Purge orphaned trash_entries rows at boot (#578)

### Documentation

- Bring task docs current and revise README prose, config section, and sibling claims (#579)
- Cap CLI README demo GIF at 720px, fix product name casing (#577)
- Update CHANGELOG.md for v0.52.0

### Maintenance

- **ci:** Bump umm-actually to v0.4.5 (#580)

## [0.52.0] — 2026-09-16

### Features

- **tasks:** Act on onCompletion when completing tasks (#570)

### Bug Fixes

- **oauth:** Align client metadata, reject secretless rows and path-prefixed PUBLIC_URL (#575)

### Documentation

- Update CHANGELOG.md for v0.51.0

### Maintenance

- Bump umm-actually to v0.4.4 (#576)

## [0.51.0] — 2026-09-15

### Features

- **tasks:** Spawn the next occurrence when a recurring task is completed, and add a recurrence param (#561)

### Bug Fixes

- **tasks:** Hard-break preservation, error decoupling, tag deduplication (#569)

### Documentation

- Update CHANGELOG.md for v0.50.4

### CI / Infrastructure

- **release:** Push branch and tag atomically (#568)

### Maintenance

- **deps-dev:** Bump the development group with 3 updates (#574)
- **deps:** Bump the production group with 3 updates (#572)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.9 to 4.38.0 (#573)

## [0.50.4] — 2026-09-13

### Features

- **tasks:** Round-trip advisories and single-field serialization on task writes (#562)

### Documentation

- Update CHANGELOG.md for v0.50.3

## [0.50.3] — 2026-09-12

### Features

- **vault:** Honor "Move to system trash" as .trash/ with a retention sweep (#565)

### Bug Fixes

- **vault:** Log write-path cleanup failures instead of swallowing them (#560)

### Documentation

- Update CHANGELOG.md for v0.50.2

### CI / Infrastructure

- Wire the phases review-dispatch input to the UMM_PHASES repo variable (#563)

### Maintenance

- **hooks:** Install deps at session start and worktree entry (#564)
- Bump umm-actually to v0.4.3 (#567)

## [0.50.2] — 2026-09-11

### Bug Fixes

- **vault:** Claim trash targets exclusively so a delete never overwrites a trash copy (#557)
- Reject absolute note paths, guard protected paths on the canonical form, and support case-only renames (#556)

### Documentation

- Update CHANGELOG.md for v0.50.1

### CI / Infrastructure

- **cli-release:** Serialize with server releases and push branch and tag atomically (#558)

### Maintenance

- **deps-dev:** Bump the development group with 3 updates (#559)

## [0.50.1] — 2026-09-11

### Bug Fixes

- **test:** Use node:http request.destroy() for browser-disconnect test (#554)

### Documentation

- Update CHANGELOG.md for v0.50.0

### Other Changes

- Register temp-dir cleanup in the init-setup-user spec (#555)
- **setup:** Give the disconnect-survival test explicit waitFor budgets (#553)
- **deps:** Stub adm-zip with empty-npm-package to clear GHSA-vwc7-r8mq-g2x9 (#552)
- **deps:** Override smol-toml to 1.8.0 to clear GHSA-7w5x-hrqm-74c2 (#551)

## [0.50.0] — 2026-09-10

### ⚠ BREAKING CHANGES

- `vault_memory_recall` param `max_results` renamed to `limit`. `vault_search` params `limit`, `snippet_tokens`, and `include_leading_callout` moved from `filters` to top level — old clients sending `filters.limit` etc. will have the values silently stripped (hard error once deep-strict lands in `^strict-tool-inputs`).

### Features

- **vault-crud:** Honor Obsidian's Deleted files setting in vault_delete_note (#543)
- **mcp-core:** Explicit .default() on 24 tool params (#547)
- V1 rename sweep — max_results→limit, un-nest search presentation params, gate patch-note refs (#545)

### Bug Fixes

- **oauth:** Use seconds-based TTL in sliding-expiry test assertion (#544)

### Documentation

- Update CHANGELOG.md for v0.49.1

### Maintenance

- **deps:** Bump node from `50c3b2f` to `6950b66` (#549)
- **deps-dev:** Bump the development group with 2 updates (#550)

### Other Changes

- **deps:** Bump commander to 15.0.0 and drop its Dependabot major ignore (#548)
- **oauth:** Clean up guard-hook warnings in oauth-provider.test.ts (#546)
- **mcp-core:** Pin the MCP wire surface with a per-combo snapshot baseline (#537)

## [0.49.1] — 2026-09-08

### ⚠ BREAKING CHANGES

- the CLI now requires Node.js >= 22.12. On Node 20 it exits with an upgrade message instead of running. The server image is unaffected.

### Features

- **cli:** Drop Node 20, require Node >= 22.12 (#538)

### Bug Fixes

- **deps:** Bump hono to 4.13.7 and js-yaml override to 4.3.2 (#542)

### Documentation

- Update CHANGELOG.md for v0.49.0

### CI / Infrastructure

- Expose diff_exclude_paths and respect_linguist_generated in umm_review.yml (#541)

### Maintenance

- Bump umm-actually to v0.4.1 (#540)
- **deps-dev:** Bump the development group with 5 updates (#539)

## [0.49.0] — 2026-09-06

### Features

- **tasks:** Add subtask_progress to every vault_list_tasks entry (#536)
- **cli:** Validate env vars up front in init and configure (#533)

### Bug Fixes

- Align context_budget_tokens fallback with v0.4.0 default (300K) (#535)
- **scripts:** Echo command descriptions instead of raw command strings in dev.ts (#526)
- **scripts:** Keep the instance host out of waitForDocker log lines (#525)

### Documentation

- Update CHANGELOG.md for v0.48.3

### Maintenance

- **deps:** Bump umm-actually to v0.4.0 (#534)
- **deps:** Bump the production group across 1 directory with 4 updates (#529)
- **deps:** Bump aws-actions/configure-aws-credentials from 6.2.3 to 6.2.4 (#527)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.8 to 4.37.9 (#530)
- **deps:** Bump node from `0711b54` to `50c3b2f` (#528)
- **deps-dev:** Bump the development group with 5 updates (#531)
- **deps:** Bump docker/setup-qemu-action from 4.2.0 to 4.3.0 (#532)

## [0.48.3] — 2026-09-04

### Features

- **deploy:** Lightsail:up derives PUBLIC_URL from CUSTOM_DOMAIN or the gateway (#523)
- **setup:** Name the platform's settings tab on the setup page (#520)

### Bug Fixes

- **setup:** Make the already-configured page mode-neutral (#522)

### Documentation

- Update CHANGELOG.md for v0.48.2

### CI / Infrastructure

- **deploy:** Emit host health warnings after instance deploys (#524)

## [0.48.2] — 2026-09-03

### Bug Fixes

- **deps:** Bump fast-uri to 3.1.7 and qs to 6.16.0 (#521)

### Documentation

- Add GOVERNANCE.md, ROADMAP.md, and a secrets-management policy (#517)
- Describe VAULT_NAME as the vault's name in Obsidian, not Obsidian Sync (#519)
- Update CHANGELOG.md for v0.48.1

## [0.48.1] — 2026-09-02

### Documentation

- **remote:** Setup mode guides — OBSIDIAN_AUTH_TOKEN optional (#516)
- Update CHANGELOG.md for v0.48.0

### CI / Infrastructure

- Bump umm-actually to v0.3.14 (#518)

## [0.48.0] — 2026-09-01

### Features

- **remote:** Setup mode — browser sign-in to Obsidian Sync when no token is configured (#500)

### Bug Fixes

- **docs:** Cache-bust stale Gitleaks badge (#515)

### Documentation

- Update CHANGELOG.md for v0.47.0

## [0.47.0] — 2026-09-01

### Features

- **tasks:** Add position param to create and update task tools (#512)
- **oauth:** Revoke the grant on refresh-token reuse (#510)

### Bug Fixes

- **config:** Reject VAULT_PATH and STORAGE_ROOT containing glob characters (#513)
- **oauth:** Re-enable express-rate-limit validation (#511)

### Documentation

- Update CHANGELOG.md for v0.46.0

### CI / Infrastructure

- **gitleaks:** Scan only the ref under test, bump to 8.30.1 (#509)

### Maintenance

- **lint:** Enforce no-nested-ternary (#514)

## [0.46.0] — 2026-08-31

### Features

- **oauth:** Bind access tokens with iss/aud and shorten their lifetime to 6h (#508)

### Bug Fixes

- **oauth:** Grant the vault scope when a client requests none (#507)

### Documentation

- Update CHANGELOG.md for v0.45.0

### CI / Infrastructure

- **gitleaks:** Scan main plus the pull request's commits, not every branch (#505)

### Maintenance

- **sst:** Keep API Gateway and authorizer CloudWatch logs for 1 year (#504)
- **deps:** Bump the production group across 1 directory with 2 updates (#501)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.7 to 4.37.8 (#502)
- **deps-dev:** Bump the development group with 5 updates (#503)

## [0.45.0] — 2026-08-27

### Features

- Add vault_replace_span and vault_insert_at_anchor tools (#495)

### Documentation

- Update CHANGELOG.md for v0.44.0

### Maintenance

- Bump umm-actually to v0.3.13 (#499)

## [0.44.0] — 2026-08-27

### ⚠ BREAKING CHANGES

- `vault_update_task` renames `lane` to `heading` and clears `priority` with `null` instead of `"none"`.

### Features

- Vault_create_task + vault_update_task expansion (task CRUD family) (#494)

### Documentation

- Update CHANGELOG.md for v0.43.0

### Maintenance

- **deps:** Bump umm-actually to v0.3.12 (#498)

## [0.43.0] — 2026-08-27

### Features

- Protect file-configured daily notes folder from deletion and moves (#497)

### Documentation

- Update CHANGELOG.md for v0.42.1

### Maintenance

- Add knip and markdownlint-cli2 as pre-commit hooks (#496)

## [0.42.1] — 2026-08-25

### Features

- **cli:** Replace Docker-based get-sync-token with native Obsidian API call (#492)

### Bug Fixes

- **cli:** Strip quoted values from .env before docker run (#491)

### Documentation

- Align descriptions with one-click deploy positioning; add DAILY_NOTES env vars (#487)
- Update CHANGELOG.md for v0.42.0

### Maintenance

- Add 30m job timeout to umm-review workflow (#493)
- Replace CLAUDE.md with symlink to AGENTS.md (#489)
- Sync code standards from vault (#488)

## [0.42.0] — 2026-08-24

### ⚠ BREAKING CHANGES

- `TRUST_FORWARDED_HEADER` is removed. Replace `TRUST_FORWARDED_HEADER=true` with `TRUST_FORWARDED_HOPS=1` (or the hop count you already set); `TRUST_FORWARDED_HEADER=false` is the new default, `TRUST_FORWARDED_HOPS=0`.

### Features

- **oauth:** Sweep client registrations that never turned into a session (#483)

### Bug Fixes

- **search:** One malformed note no longer prevents server startup (#486)
- **deploy:** Trust the gateway's Forwarded header behind a locked tunnel; TRUST_FORWARDED_HOPS replaces TRUST_FORWARDED_HEADER (#484)

### Documentation

- Update CHANGELOG.md for v0.41.0

## [0.41.0] — 2026-08-23

### ⚠ BREAKING CHANGES

- Upgrading clears every stored refresh token; each OAuth client re-authorizes once through the consent page when its access token expires (within 24 hours). Rotating `MCP_AUTH_TOKEN` now ends every OAuth session immediately.

### Features

- **oauth:** Bind refresh tokens to MCP_AUTH_TOKEN and their client so rotation revokes every session (#482)

### Documentation

- Update CHANGELOG.md for v0.40.1

## [0.40.1] — 2026-08-22

### Documentation

- **readme:** Comparison table for the remote deployment paths; rules between top-level sections (#481)
- Update CHANGELOG.md for v0.40.0

## [0.40.0] — 2026-08-22

### Features

- **deploy:** One-click Render and Railway deployments for the remote image (#480)

### Bug Fixes

- **remote:** Read the Sync client's file record in the deletion-storm guard; boot the remote image in CI on both architectures (#475)
- **remote:** Stop on a fresh volume when VAULT_NAME is unset (#476)

### Documentation

- **contributing:** List every check the main ruleset requires
- Update CHANGELOG.md for v0.39.0

### Maintenance

- **deps-dev:** Bump the development group with 3 updates (#478)
- **deps:** Bump @napi-rs/canvas from 1.0.6 to 1.0.7 in the production group (#477)
- **deps:** Bump docker/setup-buildx-action from 4.2.0 to 4.3.0 (#479)

## [0.39.0] — 2026-08-21

### Features

- **remote:** STORAGE_ROOT single-volume mode and PUBLIC_URL derivation at boot (#472)

### Bug Fixes

- Mirror the owner check in the umm_review concurrency noop guard (#474)

### Documentation

- Update CHANGELOG.md for v0.38.2

### Maintenance

- Bump umm-actually to v0.3.11 (#473)

## [0.38.2] — 2026-08-20

### Bug Fixes

- **search:** Apply folder filters in SQL before the candidate window on every hybrid-search leg (#471)

### Refactoring

- **search:** Extract hybrid search pipeline into hybrid-search.ts (#470)

### Documentation

- Add v0.38.1 security section to CHANGELOG (#469)
- Update CHANGELOG.md for v0.38.1

## [0.38.1] — 2026-08-20

### ⚠ BREAKING CHANGES

- self-hosted deployments behind a reverse proxy or tunnel (Caddy, nginx, Cloudflare Tunnel) must set `TRUST_PROXY_HOPS=1` — without it, all clients share the proxy's OAuth rate-limit budget. The AWS reference deployment and direct-exposure setups need no action.

### Bug Fixes

- **security:** Gate Forwarded/X-Forwarded-For client-IP trust behind explicit proxy config (#468)

### Documentation

- Update CHANGELOG.md for v0.38.0

### Security

- This release fixes GHSA-wm5v-9236-597m (High, CVSS 7.5): spoofed `Forwarded`/`X-Forwarded-For` headers could bypass the per-client OAuth rate limit. All deployments `<= 0.38.0` should upgrade. Details: https://github.com/aliasunder/vault-cortex/security/advisories/GHSA-wm5v-9236-597m

## [0.38.0] — 2026-08-20

### Features

- **search:** Embed non-markdown file content for semantic search (#463)

### Documentation

- Add OpenSSF Best Practices badge to README (#465)
- Replace License badge with OpenSSF Scorecard badge (#461)
- Update CHANGELOG.md for v0.37.4

### CI / Infrastructure

- Cosign keyless signing for GitHub releases (#466)

### Maintenance

- Add test:coverage npm script (#467)
- Bump umm-actually to v0.3.10 (#464)

### Other Changes

- **cli:** Interactive PTY integration tests via node-pty (#462)
- **integration:** Error contract tests for documented tool error paths (#460)

## [0.37.4] — 2026-08-19

### Bug Fixes

- **init:** Guard against empty-vault deletion storm on partial volume wipe (#458)
- **logger:** Resolve source locations to .ts via source maps (#459)

### Documentation

- Update CHANGELOG.md for v0.37.3

### Maintenance

- **deps:** Bump the production group with 2 updates (#455)
- **deps-dev:** Bump puppeteer from 25.6.0 to 25.7.0 in the development group (#456)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.6 to 4.37.7 (#457)
- Add TypeScript 7 via dual-install with npm aliasing (#454)

## [0.37.3] — 2026-08-18

### Bug Fixes

- **search:** Pin ONNX threads to prevent healthz starvation during bulk embedding (#452)

### Documentation

- Update CHANGELOG.md for v0.37.2

### Maintenance

- Bump umm-actually to v0.3.9 (#453)

## [0.37.2] — 2026-08-18

### Features

- **daily-notes:** Extend moment→Luxon token map, reject all unsupported tokens (#451)

### Bug Fixes

- **move:** Filesystem-verify backlinks under lock to close index-lag race (#450)

### Documentation

- Update CHANGELOG.md for v0.37.1

### Maintenance

- Bump umm-actually to v0.3.7 (#449)

### Other Changes

- End-to-end integration tests over real HTTP+MCP transport (#448)

## [0.37.1] — 2026-08-18

### Features

- **patch:** Child-section guard on replace with include_children opt-in (#447)

### Documentation

- Update CHANGELOG.md for v0.37.0

## [0.37.0] — 2026-08-17

### Features

- **config:** Read-only mode and per-tool disabling via a declarative tool registry (#442)

### Bug Fixes

- **cli:** Three-valued start status prevents destructive restart after health timeout (#446)

### Documentation

- Update CHANGELOG.md for v0.36.4
- **agents:** Re-distill code standards from vault notes (#444)

## [0.36.4] — 2026-08-15

### Bug Fixes

- **remote:** Gate service startup on first-sync completion (#440) (#441)

### Documentation

- Update CHANGELOG.md for v0.36.3

### CI / Infrastructure

- Bump umm-actually to v0.3.6 and wire the request timeout (#443)

### Maintenance

- **deps:** Bump the production group with 2 updates (#438)
- **deps:** Bump node from `ac39e4b` to `0711b54` (#437)
- **deps-dev:** Bump the development group with 6 updates (#439)

## [0.36.3] — 2026-08-14

### Features

- **cli:** Daily notes folder and format in the settings chooser (#433)

### Bug Fixes

- **pdf:** Body-dominant headings, visual line order, inline code, and list-marker rejoin in text renditions (#435)

### Documentation

- **deploy:** Signpost the one-shot token step and no-Compose path in remote manual setup (#436)
- **deploy:** Surface CLI lifecycle commands across the deploy guides (#432)
- **readme:** Add community deployments section linking flytzen/vault-cortex-aca (#434)
- Update CHANGELOG.md for v0.36.2

### CI / Infrastructure

- Bump umm-actually action to v0.3.5 (#431)

## [0.36.2] — 2026-08-13

### ⚠ BREAKING CHANGES

- paths containing dot-prefixed segments (`.obsidian/`, `.trash/`, dotfiles) are now rejected by all vault read, write, move, delete, and listing operations. Clients that read or wrote files inside hidden folders must stop, or the operator should relocate that content into visible folders. This matches Obsidian, which does not surface hidden paths at all.

### Features

- **daily-notes:** Folder/format env settings, config-read retry, and default-on SYNC_CONFIGS (#429)
- **security:** Block hidden paths in all vault operations (#428)

### Documentation

- Update CHANGELOG.md for v0.36.1

## [0.36.1] — 2026-08-13

### Features

- Extend file content search to PDF and text files (#425)

### Documentation

- Update CHANGELOG.md for v0.36.0

## [0.36.0] — 2026-08-11

### Features

- **search:** Canvas file content FTS + graph parity (#424)

### Documentation

- Update CHANGELOG.md for v0.35.2

## [0.35.2] — 2026-08-09

### Features

- **oauth:** Advertise the RFC 9728 metadata URL on 401 responses (#423)
- **oauth:** Serve RFC 9728 path-suffixed discovery route for /mcp (#422)

### Bug Fixes

- Render PDF pages with self-contained fonts so text survives fontless containers (#421)

### Documentation

- Refresh wiki.json, complete @latest sweep, reconcile npm keywords (#420)
- Update CHANGELOG.md for v0.35.1

## [0.35.1] — 2026-08-08

### Features

- **cli:** Auto-verify what we can, guide what we can't — health-check messaging, Docker detection, @latest (#411)

### Bug Fixes

- **oauth:** Enforce the documented 5 req/min rate limit on flow endpoints (#417)
- **security:** Bump js-yaml override to 4.3.1 (#416)

### Documentation

- Update SECURITY.md scope and container hardening (#408)
- Update CHANGELOG.md for v0.35.0

### CI / Infrastructure

- Push GHCR images with the built-in GITHUB_TOKEN; make instance GHCR auth optional (#419)

### Maintenance

- **deps:** Bump nanoid to 3.3.18 for GHSA-2v37-7h3g-55p8 (#418)
- **deps-dev:** Bump the development group across 1 directory with 6 updates (#413)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.3 to 4.37.6 (#414)
- **deps:** Bump docker/login-action from 4.5.2 to 4.6.0 (#415)
- **deps:** Bump obsidian-headless from 0.0.13 to 0.0.14 in /obsidian-headless (#412)
- Bump umm-actually to v0.3.3 (#407)

## [0.35.0] — 2026-08-04

### Features

- Add start_line/limit line paging to vault_read_note (#406)

### Documentation

- Update CHANGELOG.md for v0.34.0

### CI / Infrastructure

- **deploy:** Stamp the OCI revision label on release images (#401)

### Maintenance

- **deps:** Bump better-sqlite3 13.0.1 → 13.0.2 (#405)
- Bump umm-actually to v0.3.2, raise scan byte cap to 512 KiB (#403)
- **deps:** Resolve OSV advisories via in-range transitive bumps (#404)

## [0.34.0] — 2026-08-03

### Features

- **files:** Line paging for vault_read_file text results (#397)

### Documentation

- Update CHANGELOG.md for v0.33.7

### CI / Infrastructure

- Bump umm-actually to v0.3.1 (#399)
- Replace PR-Agent with umm-actually for PR review (#398)

### Maintenance

- **deps:** Bump fast-uri from 3.1.4 to 3.1.5 (#400)

## [0.33.7] — 2026-08-03

### Features

- **cli:** Guided optional settings in init + configure subcommand (#393)

### Documentation

- **readme:** Frame the CLI as the server's lifecycle manager in Quick Start (#396)
- **readme:** Rewrite How It Works as a capability-led system overview (#395)
- Update CHANGELOG.md for v0.33.6

### Other Changes

- **cli:** Consolidate scripted Prompts and DockerRunner stubs into a shared helper (#394)

## [0.33.6] — 2026-08-01

### Features

- **cli:** Add down, logs, and restart lifecycle subcommands (#381)

### Bug Fixes

- **locks:** Fold lock keys so path spellings of one file mutually exclude (#392)
- **memory:** Reject near-duplicate section names instead of fragmenting (#387)
- **ci:** Keep Docker Hub short description within its 100-byte limit (#386)

### Documentation

- Update CHANGELOG.md for v0.33.5

### CI / Infrastructure

- Per-arch image build + boot smoke on every PR (#385)

### Maintenance

- **deps:** Bump the production group across 1 directory with 3 updates (#390)
- **deps:** Bump docker/login-action from 4.5.1 to 4.5.2 (#388)
- **deps:** Bump The-PR-Agent/pr-agent from 0.39.0 to 0.41.0 (#389)
- **deps-dev:** Bump the development group with 3 updates (#391)

## [0.33.5] — 2026-07-30

### Bug Fixes

- **docker:** Trixie base so arm64 native prebuilds load; execute bindings per-arch at build time (#384)

### Documentation

- Update CHANGELOG.md for v0.33.4

## [0.33.4] — 2026-07-30

### Features

- Recognize setext headings per CommonMark §4.3 (#380)

### Bug Fixes

- Make upsertNote and removeNote atomic; state busy_timeout explicitly (#382)

### Documentation

- **readme:** Surface memory + file-tools opt-outs in feature sections, add Memory architecture link (#383)
- Update CHANGELOG.md for v0.33.3

## [0.33.3] — 2026-07-29

### Features

- Recognize empty ATX headings (##, ## ) (#379)

### Bug Fixes

- Accept tab separators and leading spaces in ATX headings (CommonMark §4.2) (#378)

### Documentation

- Update CHANGELOG.md for v0.33.2

## [0.33.2] — 2026-07-26

### Features

- Surface leading content in outline and warn on displacing prepends (#372)

### Documentation

- **security:** Fix stale directional self-reference in Runtime Hardening intro (#377)
- **devin:** Slim wiki.json purposes to structural descriptions (#376)
- Update CHANGELOG.md for v0.33.1

## [0.33.1] — 2026-07-26

### Features

- **scripts:** Generate and publish the LobeHub Marketplace manifest (#373)

### Bug Fixes

- **deps:** Bump brace-expansion to 5.0.8 for CVE-2026-14257 (#374)

### Documentation

- **architecture:** Consolidate fragmented sections, add Contents line, scannability pass (#375)
- Update CHANGELOG.md for v0.33.0

## [0.33.0] — 2026-07-25

### Features

- Add FILE_TOOLS_ENABLED env var to conditionally hide file tools (#363)

### Documentation

- Update CHANGELOG.md for v0.32.0

### Maintenance

- **deps-dev:** Bump postcss from 8.5.16 to 8.5.23 (#371)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.1 to 4.37.3 (#364)
- **deps:** Bump the production group across 1 directory with 3 updates (#369)
- **deps:** Bump actions/checkout from 7.0.0 to 7.0.1 (#365)
- **deps:** Bump docker/login-action from 4.4.0 to 4.5.1 (#366)
- **deps:** Bump ossf/scorecard-action from 2.4.3 to 2.4.4 (#367)
- **deps:** Bump aws-actions/configure-aws-credentials from 6.2.2 to 6.2.3 (#368)
- **deps-dev:** Bump the development group with 3 updates (#370)

## [0.32.0] — 2026-07-22

### ⚠ BREAKING CHANGES

- `vault_read_asset` renamed to `vault_read_file`, `vault_list_assets` renamed to `vault_list_files`, `MAX_ASSET_BYTES` renamed to `MAX_FILE_BYTES`, outgoing_links `kind` value changed from `"asset"` to `"file"`, and `vault_list_files` response key changed from `assets` to `files`.

### Bug Fixes

- Reject control characters in write tool content params (#361)

### Refactoring

- Rename asset → file in MCP tool names, env var, and docs (#362)

### Documentation

- Update CHANGELOG.md for v0.31.2

### Maintenance

- **deps:** Ignore @hono/node-server GHSA-frvp in OSV scanner (#360)

## [0.31.2] — 2026-07-21

### Bug Fixes

- **deps:** Bump hono and fast-uri to resolve transitive CVEs (#359)

### Documentation

- Add @latest to all npx vault-cortex commands (#358)
- Update CHANGELOG.md for v0.31.1

## [0.31.1] — 2026-07-21

### Documentation

- Surface asset capability across all short-form descriptions (#357)
- Update CHANGELOG.md for v0.31.0

## [0.31.0] — 2026-07-21

### Features

- **assets:** PDF page rendering via raw: true (#356)

### Bug Fixes

- **deps:** Bump js-yaml override to 4.3.0 (CVE-2026-59869) (#355)

### Documentation

- Update CHANGELOG.md for v0.30.1

### Maintenance

- **deps-dev:** Bump brace-expansion from 5.0.6 to 5.0.7 (#354)

## [0.30.1] — 2026-07-20

### Features

- **assets:** PDF text extraction via unpdf (#352)

### Documentation

- **agents:** Sync code standards from vault Reference notes (#353)
- Update CHANGELOG.md for v0.30.0

## [0.30.0] — 2026-07-19

### Features

- **assets:** Vault_read_asset + vault_list_assets — read and browse non-markdown vault files (#351)

### Bug Fixes

- **deps:** Override adm-zip to 0.6.0 for CVE-2026-39244 (#350)

### Documentation

- Update CHANGELOG.md for v0.29.7

### Maintenance

- **lint:** Enforce AGENTS.md code-style rules via eslint (#349)
- **lint:** Enforce module layering boundaries via no-restricted-imports (#348)

## [0.29.7] — 2026-07-18

### Bug Fixes

- **move-note:** Rewrite relative asset links inside a moved note (#347)
- **cli:** Stop the container ID printing raw into the wizard output (#341)

### Documentation

- **cli:** Re-record demo GIF at 940x560 to fix README footprint (#346)
- Name Docker-compatible runtimes in Quick Start and CLI requirements (#340)
- Update CHANGELOG.md for v0.29.6

### Maintenance

- **deps:** Bump node from `cb4e8f7` to `6f7b03f` (#343)
- **deps:** Bump actions/setup-node from 6.4.0 to 7.0.0 (#342)
- **deps:** Bump github/codeql-action/upload-sarif from 4.37.0 to 4.37.1 (#344)
- **deps-dev:** Bump the development group with 2 updates (#345)

## [0.29.6] — 2026-07-17

### Documentation

- CLI commands index, CLI-first deploy guides, dedup + jargon sweep, DEPLOY.md TOC (#339)
- Update CHANGELOG.md for v0.29.5

## [0.29.5] — 2026-07-17

### Features

- **cli:** Add get-sync-token subcommand with auto-capture via volume mount (#331)

### Bug Fixes

- **search:** Resolve asset targets written with extensions by relative path and path suffix (#338)
- **links:** Extract markdown-style links to non-md and extensionless targets (#336)

### Documentation

- Update CHANGELOG.md for v0.29.4

## [0.29.4] — 2026-07-16

### Features

- **deploy:** Pass optional config vars through CI, state .env defaults explicitly, and restructure deploy guides (#333)

### Bug Fixes

- **deploy:** Omit user-specific overrides from .env when unset (#337)
- **deploy:** Sync test_deploy.yml env template with deploy.yml (#335)
- **build:** Skip puppeteer's Chrome download during npm ci, install on demand for the render script (#334)

### Documentation

- Update CHANGELOG.md for v0.29.3

## [0.29.3] — 2026-07-15

### ⚠ BREAKING CHANGES

- `npx vault-cortex init` no longer generates `docker-compose.yml`. Existing compose files are orphaned (not deleted) and can be removed. Use `npx vault-cortex upgrade` instead of `docker compose up -d`.

### Features

- **cli:** Replace docker compose with docker run + upgrade subcommand (#329)
- **cli:** Add beta publish option to Release CLI workflow (#330)

### Bug Fixes

- Trim DOCKERHUB.md to stay under Docker Hub's 25KB limit (#332)
- Bust apt-get upgrade cache in deploy and test-deploy workflows (#328)

### Documentation

- Fix roadmap phase lettering (3a, 3b, 3c) (#327)
- R9 task queries → task management, reorder roadmap (#326)
- Update CHANGELOG.md for v0.29.2

## [0.29.2] — 2026-07-13

### Features

- Add Puppeteer-based social preview render script (#325)

### Documentation

- Update CHANGELOG.md for v0.29.1

## [0.29.1] — 2026-07-13

### Documentation

- Drop hardcoded tool/prompt counts from all surfaces (#324)
- Add dedicated Tasks section to README (#323)
- Update CHANGELOG.md for v0.29.0

## [0.29.0] — 2026-07-13

### Features

- Vault_update_task tool + vault_list_tasks Kanban enrichment (#321)

### Bug Fixes

- **ci:** Trim Docker Hub short-description to fit 100-byte limit (#322)

### Documentation

- Update CHANGELOG.md for v0.28.4

## [0.28.4] — 2026-07-13

### Bug Fixes

- **search:** Replace memory recall's absolute rerank floor with adaptive threshold (#312)
- **ci:** Generate WAF-safe DOCKERHUB.md for Docker Hub description sync (#320)

### Documentation

- Update CHANGELOG.md for v0.28.3

### Maintenance

- **deps:** Bump peter-evans/dockerhub-description from 4.0.0 to 5.0.0 (#317)
- **deps:** Bump obsidian-headless from 0.0.12 to 0.0.13 in /obsidian-headless (#318)
- **deps-dev:** Bump sst from 4.17.0 to 4.17.1 in the development group (#319)

## [0.28.3] — 2026-07-12

### Features

- Env var consolidation — sync script, drift tests, AGENTS.md checklist (#314)

### Bug Fixes

- Hash-pin obsidian-headless via lockfile in Docker remote target (#315)
- **ci:** Run Docker Hub description sync on release, not README push (#316)

### Documentation

- Update CHANGELOG.md for v0.28.2

## [0.28.2] — 2026-07-12

### ⚠ BREAKING CHANGES

- `vault_write_note` now rejects with `"note already exists"` when writing to an existing path. Callers that intend to replace an existing note must pass `overwrite: true`.

### Features

- **vault-crud:** Default vault_write_note to create-only with opt-in overwrite (#311)

### Documentation

- Update CHANGELOG.md for v0.28.1

### CI / Infrastructure

- Mirror Docker images to Docker Hub alongside GHCR (#313)

### Maintenance

- Optimize social-preview.png with optipng (351KB → 79KB) (#310)

## [0.28.1] — 2026-07-12

### Documentation

- Lead memory-recall copy with the current-perspective use (#309)
- Update CHANGELOG.md for v0.28.0

## [0.28.0] — 2026-07-12

### Features

- **mcp:** Vault_memory_recall — entry-granular hybrid retrieval over the memory layer (#306)
- **memory:** Entry-policy convention, Agents template, memory template updates, and memory tool description improvements (#307)

### Bug Fixes

- **search:** Rescue zero-result memory recall + post-Phase-3 doc sweep (#308)

### Documentation

- Update CHANGELOG.md for v0.27.2

## [0.27.2] — 2026-07-11

### Features

- **search:** Add created/modified date-range filters to vault_search (#302)

### Bug Fixes

- **search:** Rescan newly-created directories the watcher scan raced past (#303)

### Documentation

- Update CHANGELOG.md for v0.27.1

### CI / Infrastructure

- **dependabot:** Ignore TypeScript majors until typescript-eslint supports them (#304)

### Maintenance

- **deps-dev:** Bump the development group with 6 updates (#305)
- **deps:** Bump actions/create-github-app-token from 2.2.2 to 3.2.0 (#300)
- **deps:** Bump aws-actions/configure-aws-credentials from 6.2.1 to 6.2.2 (#299)
- **deps:** Bump github/codeql-action/upload-sarif from 4.36.3 to 4.37.0 (#298)
- **deps:** Bump node from `b31e7a4` to `cb4e8f7` (#297)

## [0.27.1] — 2026-07-10

### Documentation

- **docker:** Correct stale tool count in image descriptions (25 → 26) (#296)
- Update CHANGELOG.md for v0.27.0

## [0.27.0] — 2026-07-10

### ⚠ BREAKING CHANGES

- the published image is renamed `ghcr.io/aliasunder/vault-mcp` → `ghcr.io/aliasunder/vault-cortex` and now ships two targets (`:latest` = MCP server only; `:remote` = server + bundled Obsidian Sync under s6-overlay). The legacy `vault-mcp` package stops receiving tags at this release; already-published tags remain pullable indefinitely, frozen at the last pre-rename version. To migrate a local setup, point `image:` at `ghcr.io/aliasunder/vault-cortex:latest`; for a remote two-service setup, switch to the single-service `deploy/remote/docker-compose.yml` (`:remote` bundles sync) — the `.env` carries over unchanged.

### Features

- **docker:** Single OCI image — two-target build, fork absorption, image rename (#291)

### Documentation

- Document image updates in quickstart READMEs and CLI connect message (#295)
- Update CHANGELOG.md for v0.26.9

## [0.26.9] — 2026-07-09

### Documentation

- Order cross-section move as add-at-target before remove-from-source (#294)
- Update CHANGELOG.md for v0.26.8

### CI / Infrastructure

- Add Test Deploy workflow — deploy any branch to the instance without a release (#293)

## [0.26.8] — 2026-07-09

### Features

- Switch obsidian-sync image to maintained fork (#288)

### Bug Fixes

- Carry sessionId into tool and data-layer logs via lazy child props (#292)
- Strip MCP tool name from protected-path delete error (#290)
- Log error name and stack trace in error middleware, enable source maps (#289)
- **docs:** Rewrite wiki.json overview to lead with capabilities (#287)
- **cli:** Add bookend rules and section dividers to connect output (#283)

### Documentation

- Update CHANGELOG.md for v0.26.7

### CI / Infrastructure

- Guard server.json description length in publish workflow (#286)
- Enrich umm-actually review instructions from ship-check (#285)
- Consolidate umm-actually bot to single /improve run (#284)

## [0.26.7] — 2026-07-07

### Documentation

- Task query highlights, cost reframing, and instance size corrections (#282)
- Document safety and hardening patterns (#281)
- Update CHANGELOG.md for v0.26.6

## [0.26.6] — 2026-07-07

### Documentation

- **search:** Fix vault_list_tasks Kanban examples and clarify folder scope (#280)
- Update CHANGELOG.md for v0.26.5

## [0.26.5] — 2026-07-07

### Features

- **search:** Accept arrays for heading and status in vault_list_tasks (#277)

### Bug Fixes

- **parser:** Make task and heading parsers comment-aware (#278)

### Documentation

- Update CHANGELOG.md for v0.26.4

### CI / Infrastructure

- Make PR-Agent suggestion count configurable (#279)
- Switch PR review to Umm-actually bot with 4-phase pipeline (#276)

## [0.26.4] — 2026-07-07

### Bug Fixes

- **search:** Cascade sort uses per-field default directions + add position sort (#273)
- **parser:** Make fence state machine blockquote-aware (#274)

### Documentation

- Update CHANGELOG.md for v0.26.3

### CI / Infrastructure

- Make PR-Agent suggestion threshold configurable (#275)

### Other Changes

- Enable noUncheckedIndexedAccess (#272)
- Enable noImplicitOverride + exactOptionalPropertyTypes (#271)

## [0.26.3] — 2026-07-06

### Features

- **search:** Add is_kanban_task to TaskEntry (#269)

### Bug Fixes

- **ci:** PR-Agent model fallback + inline suggestions (#268)

### Refactoring

- Replace JSON.parse as T casts with runtime-validated parse helpers (#267)
- Replace `as NodeJS.ErrnoException` casts with runtime type guard (#266)

### Documentation

- Update CHANGELOG.md for v0.26.2

### Other Changes

- Upgrade to strict config + eliminate production `as` assertions (#270)

## [0.26.2] — 2026-07-05

### Features

- **prompt:** Daily-review consumes task index (#259)
- Enable PR-Agent inline code suggestions (#265)

### Bug Fixes

- Disable persistent comment to avoid Qodo collision (#263)
- Quote slash-prefixed keys in .pr_agent.toml (#262)

### Documentation

- Add task queries to README intro feature list (#260)
- Update CHANGELOG.md for v0.26.1

### CI / Infrastructure

- Add PR-Agent automated code review (#261)
- Remove DeepSource integration

### Maintenance

- Add inline comment + explicit remove_previous_review_comment (#264)

## [0.26.1] — 2026-07-04

### Bug Fixes

- **assets:** Regenerate social-preview.png with correct text sizing (#256)

### Documentation

- Surface task layer across user-facing docs and assets (#258)
- Update CHANGELOG.md for v0.26.0

### Maintenance

- Retire obsidian-headless-sync fork — use upstream image (#257)

## [0.26.0] — 2026-07-04

### Features

- **tasks:** Task index + vault_list_tasks — vault-wide task querying (#255)

### Documentation

- Update CHANGELOG.md for v0.25.4

### Maintenance

- **deps-dev:** Bump the development group with 2 updates (#254)
- **deps:** Bump docker/build-push-action from 7.2.0 to 7.3.0 (#253)
- **deps:** Bump picomatch from 4.0.4 to 4.0.5 in the production group (#252)
- **deps:** Bump docker/login-action from 4.2.0 to 4.4.0 (#251)
- **deps:** Bump github/codeql-action/upload-sarif from 4.36.2 to 4.36.3 (#250)
- **deps:** Bump docker/setup-buildx-action from 4.1.0 to 4.2.0 (#249)
- **deps:** Bump docker/setup-qemu-action from 4.1.0 to 4.2.0 (#248)

## [0.25.4] — 2026-07-03

### Bug Fixes

- **vault-operations:** Lock note moves and deletes against concurrent writes (#247)

### Documentation

- Update CHANGELOG.md for v0.25.3

## [0.25.3] — 2026-07-02

### Bug Fixes

- **memory:** Make vault_update_memory idempotent on exact duplicate entries (#245)
- **mcp:** Return 405 for GET /mcp instead of holding a standalone SSE stream (#246)

### Documentation

- **readme:** Update trip dogfooding stat to audited tool-call count (#244)
- Add force_deploy and ghcr-cleanup to DEPLOY.md workflow table (#243)
- Add missing files to AGENTS.md structure tree (#242)
- Update CHANGELOG.md for v0.25.2

## [0.25.2] — 2026-07-01

### Documentation

- Complete the hybrid search narrative (#241)
- Update DeepWiki annotations for Phase 2 (#240)
- Update CHANGELOG.md for v0.25.1

## [0.25.1] — 2026-07-01

### Documentation

- Polish README and ARCHITECTURE for readability (#239)
- Update CHANGELOG.md for v0.25.0

### Maintenance

- **cli:** Add cross-encoder and reranking npm keywords (#238)

## [0.25.0] — 2026-07-01

### Features

- **search:** Add cross-encoder reranker with position-aware score blending (#235)

### Refactoring

- **prompts:** Decompose prompt-definitions into prompts/ directory (#236)

### Documentation

- Update CHANGELOG.md for v0.24.0

### Maintenance

- **cli:** Update npm keywords for Phase 2 search (#237)
- Remove dead Phase 2 workflow + unused type exports (#234)

## [0.24.0] — 2026-06-30

### ⚠ BREAKING CHANGES

- Search index factory `createSearchIndex` gains an optional second parameter (`embedder`). Existing callers are unaffected.
- Docker base image changed from Alpine to Debian slim. Users with Alpine-specific customizations (apk packages, musl-linked binaries) need to update to Debian equivalents.

### Features

- **search:** Add hybrid search with RRF fusion (#224)
- **search:** Add embedding pipeline for vector search indexing (#217)

### Bug Fixes

- Normalize trailing slashes in folder filter inputs (#233)
- **search:** Run embedding pass in background so server starts immediately (#218)

### Refactoring

- **search:** Decompose search-index.ts into focused modules (#226)

### Documentation

- Update README and ARCHITECTURE for Phase 2a completion (#227)
- Update feature surface docs for hybrid search (#225)
- Update CHANGELOG.md for v0.23.12

### Maintenance

- **deps-dev:** Bump the development group across 1 directory with 3 updates (#232)
- **deps:** Bump aws-actions/configure-aws-credentials from 6.2.0 to 6.2.1 (#230)
- **deps:** Bump tailscale/github-action from 4.1.2 to 4.1.3 (#231)

### Other Changes

- Migrate Docker base image from Alpine to Debian slim (#215)

## [0.23.12] — 2026-06-29

### Features

- Add fail-fast exclusive file lock for vault write operations (#223)

### Bug Fixes

- Serialize concurrent writes to prevent TOCTOU lost updates (#220)
- Pass MEMORY_ENABLED through docker-compose to container (#219)

### Documentation

- Update CHANGELOG.md for v0.23.12
- Update CHANGELOG.md for v0.23.11

### CI / Infrastructure

- Fix skip_deploy to build image but skip instance deploy (#222)
- Add skip_deploy escape hatch to manual release workflow (#221)

## [0.23.11] — 2026-06-27

### Bug Fixes

- **search:** Include symlinked files in vault indexing and listing (#213)

### Documentation

- Update CHANGELOG.md for v0.23.10

## [0.23.10] — 2026-06-26

### Features

- **tools:** Require the ".md" extension on note-path tool inputs (#209)

### Documentation

- Fix Remote access bullet anchor to point at Deployment Options (#212)
- Update CHANGELOG.md for v0.23.9

### Maintenance

- **deps:** Bump node from `156b55f` to `a0b9bf0` (#210)
- **deps-dev:** Bump the development group with 6 updates (#211)

## [0.23.9] — 2026-06-25

### Documentation

- **tools:** Revert vault_delete_note to 4.9-era TDQS structure (#208)
- Update CHANGELOG.md for v0.23.8

### Other Changes

- Lightsail 4GB upgrade + Phase 2 deploy workflow (#207)

## [0.23.8] — 2026-06-25

### Documentation

- **tools:** Fix TDQS regressions in vault_list_property_values, vault_search_by_property, vault_delete_note (#205)
- Update CHANGELOG.md for v0.23.7

## [0.23.7] — 2026-06-25

### Documentation

- **tools:** Improve TDQS scores for 10 sub-5.0 tools (#204)
- Update CHANGELOG.md for v0.23.6

## [0.23.6] — 2026-06-25

### Documentation

- **arch:** Add SSH hardening cross-reference to Infrastructure section (#203)
- **tools:** Fix vault_get_backlinks TDQS regression, improve 4 sub-5.0 tools (#202)
- Update CHANGELOG.md for v0.23.5

## [0.23.5] — 2026-06-25

### Features

- **security:** OAuth audit logging + prompt content data markers (#198)

### Bug Fixes

- **search:** Exclude Templater syntax and daily note forward-refs from broken link detection (#200)
- **security:** Escape closing vault-content tags in prompt data markers (#201)

### Documentation

- **tools:** TDQS improvement pass across all 25 tool descriptions (#199)
- Update CHANGELOG.md for v0.23.4

## [0.23.4] — 2026-06-24

### Bug Fixes

- **move:** Handle escaped pipe wikilinks in table cells (#196)

### Documentation

- **arch:** Fix tool table accuracy and enrich Key Decisions (#197)
- **tools:** Improve TDQS scores and cross-tool discoverability (#195)
- Update CHANGELOG.md for v0.23.3

## [0.23.3] — 2026-06-24

### Features

- **search:** Non-markdown file awareness for broken link detection (#194)

### Documentation

- Update CHANGELOG.md for v0.23.2

## [0.23.2] — 2026-06-23

### Bug Fixes

- **links:** Stop counting escaped-pipe wikilinks and non-markdown assets as broken (#193)

### Documentation

- Update CHANGELOG.md for v0.23.1

## [0.23.1] — 2026-06-23

### Documentation

- Shorten Contents row labels to fit one line
- Sharpen README intro, cut redundancy, improve navigability (#192)
- Update CHANGELOG.md for v0.23.0

## [0.23.0] — 2026-06-23

### Features

- **prompts:** Enrich prompts with vault health, graph data, and actionable instructions (#189)
- **tools:** Tool_result logging sweep, input validation, memory bytes (#187)

### Documentation

- Align server.json and package.json descriptions with README positioning (#190)
- Sync AGENTS.md with tool group modules + TDQS lifts (#186)
- Update CHANGELOG.md for v0.22.0

### Other Changes

- Tighten assertions, fix naming, and add table-driven patterns across 23 test files (#188)

## [0.22.0] — 2026-06-22

### Features

- **tools:** Modular tool registration + memory layer opt-out (#185)

### Documentation

- Restructure README opening, add Why section, GIF context, and security positioning (#184)
- Update CHANGELOG.md for v0.21.1

## [0.21.1] — 2026-06-22

### Features

- **search:** Log filters and result count for vault_search (#174)

### Bug Fixes

- **ci:** Scope GHCR cleanup token to job-level packages:write (#181)
- **logging:** Include anchors in vault_delete_span log output (#180)

### Refactoring

- **utils:** Extract describeError + ENOENT fs helpers into src/utils (#171)
- **parsing:** Consolidate the fence state machine into lines.ts; memory sections via the shared parser (#169)
- **structure:** Split pure parsers into obsidian-markdown/ and MCP wiring into mcp-core/ (#168)

### Documentation

- **wiki:** Surface OAuth, TDQS, security toolchain, and awesome-mcp-servers listing (#183)
- Fix v0.21.0 changelog entry and delete orphan v0.20.3 tag (#182)
- Add .devin/wiki.json to steer DeepWiki page generation (#179)
- **jwt:** Clarify intentional avoidance of Luxon (#177)
- **agents:** Document module layering, dependency direction, and export conventions (#172)
- Add DeepWiki badge for auto-reindexing (#170)
- Update CHANGELOG.md for v0.21.0

### CI / Infrastructure

- Add scheduled GHCR cleanup for untagged image digests (#178)

### Maintenance

- Gitignore .DS_Store
- Revert CONFLICT_STRATEGY default from conflict to merge (#175)
- **deploy:** Set LOG_RETENTION_DAYS=365 for production (#173)

## [0.21.0] — 2026-06-21

### Features

- Add vault_delete_span for anchor-based block deletion (#166)

## [0.20.2] — 2026-06-21

### Features

- **patch:** Reject content that duplicates the target heading (#167)
- Add WINDOWS_MODE for a vault on a Windows C: drive (#164)

### Refactoring

- **links:** Extract Obsidian link domain into shared module (#165)

### Documentation

- Update CHANGELOG.md for v0.20.1

## [0.20.1] — 2026-06-21

### Features

- **vault:** Opt-in empty-folder pruning for delete and move (#163)

### Bug Fixes

- **assets:** Inline icon vector and embed font in social preview (#162)

### Documentation

- Update CHANGELOG.md for v0.20.0

## [0.20.0] — 2026-06-20

### Features

- **tools:** Add vault_move_note with vault-wide link rewriting (#160)

### Documentation

- **memory:** Document leading callouts, add created + related to templates (#161)
- Add demo GIFs to README (#159)
- Update CHANGELOG.md for v0.19.6

### Maintenance

- **deps-dev:** Bump the development group across 1 directory with 5 updates (#158)

## [0.19.6] — 2026-06-19

### Documentation

- Update CHANGELOG.md for v0.19.5

### Maintenance

- **deps:** Bump node from `21f403a` to `156b55f` (#156)
- **deps:** Bump actions/checkout from 6.0.3 to 7.0.0 (#155)
- **deps:** Bump better-sqlite3 from 12.10.0 to 12.11.1 in the production group (#154)

## [0.19.5] — 2026-06-18

### Features

- **search:** Include frontmatter in FTS5 search index (#153)

### Documentation

- Update CHANGELOG.md for v0.19.4

## [0.19.4] — 2026-06-18

### Bug Fixes

- **search:** Resolve relative (path-from-current-file) links (#152)

### Documentation

- Update CHANGELOG.md for v0.19.3

## [0.19.3] — 2026-06-18

### Bug Fixes

- **search:** Count frontmatter wikilinks in the link graph (#151)

### Documentation

- Update CHANGELOG.md for v0.19.2

## [0.19.2] — 2026-06-18

### Features

- **search:** Surface file size (bytes) in discovery tool responses (#150)

### Documentation

- Claude Desktop supports prompts (Chat + Cowork) (#149)
- Document promoted properties and fix prompt client support claims (#148)
- Update CHANGELOG.md for v0.19.1

## [0.19.1] — 2026-06-17

### ⚠ BREAKING CHANGES

- vault_read_note outline mode now returns { leading_callout?, headings } …

### Bug Fixes

- **registry:** Shorten server.json description under the 100-char cap (#147)

### Documentation

- Surface 3 guided prompts in CLI README + fix stale memory-template lists (#145)
- Update CHANGELOG.md for v0.19.0

### CI / Infrastructure

- **release:** De-duplicate identical breaking-change lines in release notes (#146)

## [0.19.0] — 2026-06-17

### ⚠ BREAKING CHANGES

- vault_read_note outline mode now returns { leading_callout?, headings } instead of a bare array of headings; clients parsing it as an array must read .headings.

### Features

- Add MCP prompts (vault-orientation, memory-review, daily-review) (#139)
- **callouts:** Surface note leading-callouts + self-documenting memory files (#140)

### Documentation

- Callout/outline docs, breaking-change release flow, tech-agnostic Phase 2 (#142)
- Update CHANGELOG.md for v0.18.2

### CI / Infrastructure

- **release:** Detect breaking changes from the merged PR, not the squash body (#143)

### Maintenance

- Bump node:24-alpine base image to clear trivy CVE (#144)

### Other Changes

- Disable CodeRabbit auto reviews (#141)

## [0.18.2] — 2026-06-15

### Bug Fixes

- **security:** Override js-yaml to 4.2.0, drop ignore files (#138)
- **security:** Eliminate js-yaml runtime path (GHSA-h67p-54hq-rp68) (#137)

### Documentation

- Foreground vault_search filter API in tool description (#136)
- Update CHANGELOG.md for v0.18.1

## [0.18.1] — 2026-06-15

### Bug Fixes

- **memory:** Resolve section names with or without the "(newest first)" suffix (#132)

### Documentation

- **coderabbit:** Clarify the scope of auto_incremental_review (#135)
- Document vault_read_note section-scoped read modes (#133)
- Update CHANGELOG.md for v0.18.0

### Other Changes

- Serialize memory writes and gate vault-mcp on sync health (#134)

## [0.18.0] — 2026-06-15

### Features

- **vault_read_note:** Add outline and section-scoped reads (#130)

### Documentation

- Update CHANGELOG.md for v0.17.8

### Maintenance

- **coderabbit:** Disable per-push incremental reviews (#131)

## [0.17.8] — 2026-06-14

### Features

- **memory:** Harden writes against partial-write and clobber data loss (#128)

### Documentation

- Update CHANGELOG.md for v0.17.7

### CI / Infrastructure

- Verify gitleaks download checksum before extracting (#129)

## [0.17.7] — 2026-06-14

### Features

- Switch obsidian-sync to the forked image, drop init-config-perms (#127)

### Documentation

- Update CHANGELOG.md for v0.17.6

## [0.17.6] — 2026-06-13

### Bug Fixes

- **cli:** Copyable, mode-consistent `init` connect output + PUBLIC_URL validation (#126)

### Documentation

- Update CHANGELOG.md for v0.17.5

## [0.17.5] — 2026-06-13

### Bug Fixes

- **cli:** Expand ~ in config dir and suggest user-scoped mcp add (#125)

### Documentation

- Update CHANGELOG.md for v0.17.4

## [0.17.4] — 2026-06-13

### Bug Fixes

- **auth:** Tolerate whitespace in consent-page token submission (#124)

### Documentation

- Update CHANGELOG.md for v0.17.3

## [0.17.3] — 2026-06-13

### Documentation

- Reroute localhost connect instructions for Claude's https-only connector dialog (#123)
- Update CHANGELOG.md for v0.17.2

## [0.17.2] — 2026-06-13

### Bug Fixes

- **deploy:** Return 401 for tokenless requests to enable MCP connect flow (#121)

### Documentation

- Update CHANGELOG.md for v0.17.1

### Maintenance

- **deps:** Bump esbuild from 0.28.0 to 0.28.1 (#122)

## [0.17.1] — 2026-06-12

### Documentation

- Update CHANGELOG.md for v0.17.0

### CI / Infrastructure

- Add Force Deploy dispatch workflow (redeploy current release) (#119)
- **deploy:** Stop emitting instance identifiers as SST outputs (#118)

## [0.17.0] — 2026-06-12

### Features

- **deploy:** Optional custom domain for API Gateway (#117)

### Documentation

- **readme:** Restructure quick start — CLI-first remote, shared connect section (#116)
- Update CHANGELOG.md for v0.16.3

## [0.16.3] — 2026-06-11

### Documentation

- Reflect Trivy PR gating and Scorecard publishing (#115)
- Update CHANGELOG.md for v0.16.2

### CI / Infrastructure

- Publish Scorecard results to the OpenSSF API (#114)
- Flip trivy-pr scan from report-only to gating (#113)
- Move workflow token writes from top level to job level (#112)
- Tool-prefixed job IDs for scan jobs (gitleaks, trivy-pr, trivy-published) (#111)

### Maintenance

- **deps-dev:** Bump the development group across 1 directory with 4 updates (#110)

## [0.16.2] — 2026-06-11

### Bug Fixes

- **deps:** Move sst to devDependencies (#100)

### Documentation

- Release flows reflect PR-only main (branch ruleset) (#108)
- Document security scanning workflows across contributor docs (#98)
- Remove mcpx feature badge from README hero (#99)
- Update CHANGELOG.md for v0.16.1

### Maintenance

- **deps:** Ignore major bumps for commander and the node base image (#109)
- **deps:** Bump yaml from 2.8.4 to 2.9.0 in the production group (#105)
- **deps:** Bump docker/setup-qemu-action from 3.7.0 to 4.1.0 (#104)
- **deps:** Bump aquasecurity/trivy-action from 0.35.0 to 0.36.0 (#103)

### Other Changes

- **docker:** Harden runtime image — apk security upgrades, drop npm (#107)
- **docker:** Pin base images by digest, add Dependabot docker updates (#101)

## [0.16.1] — 2026-06-11

### Documentation

- **readme:** Swap Glama score badge for card badge + 12h shields cache (#92)
- Update CHANGELOG.md for v0.16.0

### CI / Infrastructure

- Run Trivy published-image scan on pushes to main (#97)
- Add OpenSSF Scorecard analysis workflow (#96)
- Add Trivy image scanning + README badge (#95)
- Pin all GitHub Actions to commit SHAs (#94)

### Maintenance

- **cli:** Expand npm keywords for discoverability (#93)

## [0.16.0] — 2026-06-11

### Features

- Add `npx vault-cortex init` CLI scaffolding tool (#89)

### Bug Fixes

- Server image build broken by cli build coupling + release-notes tag filter (#91)

### Documentation

- Update CHANGELOG.md for v0.15.23

### CI / Infrastructure

- Create GitHub releases for CLI versions (#90)

## [0.15.23] — 2026-06-10

### Features

- Surface server icon and website URL in MCP serverInfo (SEP-973) (#87)

### Bug Fixes

- Vault_update_properties treats null as property deletion (#88)

### Documentation

- Update CHANGELOG.md for v0.15.22

## [0.15.22] — 2026-06-10

### Bug Fixes

- Prevent FTS5 syntax errors on punctuated vault_search terms (#86)

### Documentation

- Update CHANGELOG.md for v0.15.21

## [0.15.21] — 2026-06-10

### Bug Fixes

- Preserve frontmatter datetimes verbatim via string-preserving YAML engine (#85)

### Documentation

- Update CHANGELOG.md for v0.15.20

## [0.15.20] — 2026-06-09

### Documentation

- Promote obsidian-vault skill to dedicated README section (#84)
- Update CHANGELOG.md for v0.15.19

## [0.15.19] — 2026-06-09

### Documentation

- Update CHANGELOG.md for v0.15.18

### Other Changes

- Standardize human-readable display name to "Vault Cortex" (#83)

## [0.15.18] — 2026-06-09

### Documentation

- Update CHANGELOG.md for v0.15.17

### CI / Infrastructure

- Migrate release workflows to app client-id (#82)

## [0.15.17] — 2026-06-09

### Documentation

- Update CHANGELOG.md for v0.15.16

### Other Changes

- Lift Glama TDQS on the three lowest-scoring tools (#81)

## [0.15.16] — 2026-06-08

### Other Changes

- Add OCI image metadata so the GHCR package shows a description (#80)

## [0.15.14] — 2026-06-08

### Bug Fixes

- Build release image from the version tag so its stamp matches (#78)

### Documentation

- Update CHANGELOG.md for v0.15.13

## [0.15.13] — 2026-06-08

### Bug Fixes

- Publish multi-arch (amd64 + arm64) Docker image (#76)

### Documentation

- Harden llms-install.md against real Cline setup failures (#77)
- Add llms-install.md for Cline Marketplace setup (#75)
- Update CHANGELOG.md for v0.15.12

## [0.15.12] — 2026-06-07

### Documentation

- Lead README with banner, center badges; add banner border (#74)
- Update CHANGELOG.md for v0.15.11

### Other Changes

- Bump wordmark to SemiBold (600) on banner + social card (#73)
- Brand icon + social preview card + consistent dark-mode banner (#72)

## [0.15.11] — 2026-06-07

### Documentation

- Update CHANGELOG.md for v0.15.10

### CI / Infrastructure

- Bump mcp-publisher to v1.7.9 to fix OIDC audience 401 (#71)

## [0.15.10] — 2026-06-07

### Documentation

- Update CHANGELOG.md for v0.15.9

### CI / Infrastructure

- Auto-publish to MCP Registry on release via GitHub OIDC (#70)

## [0.15.9] — 2026-06-06

### Documentation

- Update CHANGELOG.md for v0.15.8

### Maintenance

- **deps-dev:** Bump the development group with 5 updates (#69)
- **deps-dev:** Bump typescript-eslint in the development group (#68)
- **deps:** Bump sst from 4.14.3 to 4.15.2 in the production group (#67)

## [0.15.8] — 2026-05-27

### Bug Fixes

- Sort vault_search_by_folder results by most recently modified

### Documentation

- Scope delete_note recoverability claim and add Errors sections
- Enrich low-scoring tool descriptions for Glama TDQS
- Cache-bust Glama score badge and simplify alt text (#65)
- Update CHANGELOG.md for v0.15.7

### Other Changes

- Assert every tool description includes a Returns section

## [0.15.7] — 2026-05-26

### Documentation

- Update CHANGELOG.md for v0.15.6

### Maintenance

- **deps:** Bump qs from 6.15.1 to 6.15.2 (#64)
- **deps:** Bump sst from 4.14.1 to 4.14.3 in the production group (#62)
- **deps-dev:** Bump the development group with 5 updates (#63)

## [0.15.6] — 2026-05-20

### Bug Fixes

- Grant auto_release.yml the permissions deploy.yml requires (#61)

### Documentation

- Update CHANGELOG.md for v0.15.5

## [0.15.5] — 2026-05-20

### Bug Fixes

- Static token rejected by requireBearerAuth (missing expiresAt) (#60)
- OCI package version belongs in identifier tag, not version field (#59)
- Hardcode transport.url port for MCP Registry validation (#58)

### Documentation

- Add Glama listing badge to README (#57)
- Update CHANGELOG.md for v0.15.4

## [0.15.4] — 2026-05-20

### Bug Fixes

- Server.json audit corrections + OCI ownership label (#56)

### Documentation

- Update CHANGELOG.md for v0.15.3

## [0.15.3] — 2026-05-19

### Documentation

- Link Obsidian, Obsidian Sync, and headless docs on first mention (#54)
- Update CHANGELOG.md for v0.15.2

### CI / Infrastructure

- Skip Auto Release when triggered by release App push (#53)

### Maintenance

- Registry-listing prep — server.json, glama.json, README count, release automation (#55)

## [0.15.2] — 2026-05-19

### Documentation

- Update CHANGELOG.md for v0.15.1

### CI / Infrastructure

- Authenticate release pushes via GitHub App token (#52)

## [0.15.1] — 2026-05-19

### Features

- Persist logs across deploys, prune dangling images (#50)

### Bug Fixes

- Only toggle %% comment state at line boundaries (#51)
- Bust camo proxy cache for license badge
- Format server.json + run prettier after jq in release workflow

### Documentation

- Add Gitleaks workflow status badge
- Update CHANGELOG.md for v0.15.0

### CI / Infrastructure

- Use secrets for sensitive deploy config, mask IP in logs

### Maintenance

- **deps-dev:** Bump brace-expansion from 5.0.5 to 5.0.6 (#49)

## [0.15.0] — 2026-05-19

### Features

- Add vault_update_properties + properties_only on read (#48)

### Documentation

- Update CHANGELOG.md for v0.14.0

## [0.14.0] — 2026-05-19

### Refactoring

- Readability pass — naming, comments, simplicity (#45)

### Documentation

- Fix stale references, release automation, and pre-public language (#47)
- Add ORIGIN_URL healthcheck to verify section
- Reorder verify steps, note port 8000 may be closed
- Add Auth Keys (Write) scope to Tailscale OAuth instructions
- Update CHANGELOG.md for v0.13.0

### Maintenance

- Remove dead code, unused exports, etc (#44)

### Other Changes

- Add verifyAccessToken coverage for three-tier auth (#46)

## [0.13.0] — 2026-05-18

### Features

- Close port 8000 with configurable origin routing (#43)

### Documentation

- Update CHANGELOG.md for v0.12.1

## [0.12.1] — 2026-05-18

### Bug Fixes

- Prevent port 8000 wipe by avoiding ForceNew on InstancePublicPorts (#42)

## [0.12.0] — 2026-05-18

### Features

- Restrict SSH to Tailscale with configurable firewall CIDRs (#40)

### Maintenance

- Remove unneeded type

## [0.11.3] — 2026-05-17

### Features

- Throttle API Gateway stage to 20 RPS / 40 burst (#39)

### Documentation

- Update CHANGELOG.md for v0.11.2

### CI / Infrastructure

- Add gitleaks secret scanning (#38)

## [0.11.2] — 2026-05-16

### Documentation

- OAuth 2.0 → OAuth 2.1 (#36)
- Update CHANGELOG.md for v0.11.1

### Maintenance

- Align Node references on Node 24 and fix doc inaccuracies (#37)

## [0.11.1] — 2026-05-16

### Bug Fixes

- Env-var import — default import, not namespace (#35)

## [0.11.0] — 2026-05-16

### Bug Fixes

- Collapse blank lines when vault_replace_in_note deletes text (#34)

### Documentation

- README rewrite and deployment docs for open-source (#33)
- Update CHANGELOG.md for v0.10.0

## [0.10.0] — 2026-05-16

### Features

- Auto-create memory files on first write (#32)
- Add local and remote Docker quickstart deploys (#31)

### Documentation

- Update CHANGELOG.md for v0.9.0

## [0.9.0] — 2026-05-16

### Bug Fixes

- **deps:** Resolve dependabot security alerts (#30)

### Documentation

- Add community files for open-source release (#24)
- Update CHANGELOG.md for v0.8.1

### Maintenance

- **deps:** Update all dependencies, Node 24, TypeScript 6 (#27)

## [0.8.1] — 2026-05-15

### Documentation

- Improve tool descriptions for structural edit safety (#23)
- Update CHANGELOG.md for v0.8.0

## [0.8.0] — 2026-05-15

### Features

- Externalize configuration for open-source adoption (#22)

### Documentation

- Document sort order in search-by-tag/folder/property tool descriptions
- Update CHANGELOG.md for v0.7.0

## [0.7.0] — 2026-05-14

No notable changes.

## [0.6.4] — 2026-05-14

### Features

- Add Obsidian syntax guidance to write tool descriptions (#21)

### Documentation

- Update CHANGELOG.md for v0.6.3

## [0.6.3] — 2026-05-14

### Refactoring

- Organize vault-mcp into domain subdirectories (#20) (#20)
- Replace magic string tool names with TOOL_NAMES const object map (#19)

### Documentation

- Update CHANGELOG.md for v0.6.2

## [0.6.2] — 2026-05-14

### Bug Fixes

- FTS5 hyphen-as-negation in vault_search (#18)

### Documentation

- Update CHANGELOG.md for v0.6.1

## [0.6.1] — 2026-05-14

### Bug Fixes

- Preserve trailing %% comment blocks in vault_patch_note (#17)

### Documentation

- Update CHANGELOG.md for v0.6.0

### Maintenance

- Update .gitignore

## [0.6.0] — 2026-05-13

### Features

- **vault-mcp:** Backlinks, outgoing links, and orphan detection (19 → 22) (#16)

### Documentation

- Update CHANGELOG.md for v0.5.0

## [0.5.0] — 2026-05-13

### Features

- **vault-mcp:** Daily note + property discovery tools (15 → 19) (#15)

### Bug Fixes

- **deploy:** Wait for container health before curl /healthz (#11)

### Refactoring

- **tool-definitions:** Rewrite safeHandler with try/catch (#13)

### Documentation

- Update CHANGELOG.md for v0.4.0

### Other Changes

- **vault-mcp:** Cover server.ts helpers and mcp-router.ts (#14)

## [0.4.0] — 2026-05-13

### Features

- **mcp:** Add vault_patch_note and vault_replace_in_note tools (#12)

### Refactoring

- Rename mtime → modified, convert to ISO 8601

### Documentation

- Update CHANGELOG.md for v0.3.0

## [0.3.0] — 2026-05-12

### Features

- **mcp:** FTS5 fix, search response shape, tool descriptions, new tools (#9)

### Documentation

- Update CHANGELOG.md for v0.2.0

## [0.2.0] — 2026-05-11

### Features

- **oauth:** 60-day sliding refresh + Luxon, JWT tests, doc sweep (#8)
- **sst:** Add Lightsail durability — auto-snapshot + Pulumi protect (#7)

### Documentation

- Update CHANGELOG.md for v0.1.2

## [0.1.2] — 2026-05-11

### Bug Fixes

- **ci:** Inline deploy + release in manual_release so the chain fires (#6)

## [0.1.1] — 2026-05-11

Initial tagged release — Phase 1 scaffold and core implementation.

### Features

- Phase 1 scaffold (vault-cortex remote MCP server) (#1)
- Implement vault-filesystem and search-index (Phase 1 Session 1)
- Implement Phase 1 Session 2 — memory-store, file-watcher, tool-definitions, server
- Add OAuth 2.0 with JWT tokens and defense-in-depth auth
- Add server description and instructions for Claude Desktop connector UI

### Bug Fixes

- Use dedicated deploy key to prevent instance replacement
- Run vault-mcp as UID 1000 (node user) to match vault volume
- Add init container to fix obsidian config volume permissions
- Mount obsidian config volume at correct path
- Store session in Map after handleRequest sets the session ID
- Serve MCP at /mcp endpoint (Claude Desktop compatibility iteration)
- Proper rate limiting with Forwarded header key generator, trust proxy = 1
- Disable rate limiting on OAuth endpoints
- Remove authorizer identity source so OAuth paths aren't auto-rejected
- Rebuild better-sqlite3 native addon after --ignore-scripts
- Docker build fails on husky not found and missing sst-env.d.ts
- **ci:** Add default bump value so mobile UI can dispatch manual_release (#4)

### Refactoring

- Extract MCP and OAuth routes from server.ts

### CI / Infrastructure

- Add GitHub Actions for build, deploy, and release (#3)

### Maintenance

- Collapse Dockerfile to single stage, add local dev workflow
- Add Prettier, ESLint, Husky, lint-staged and fix Node types
- Split CLAUDE.md into AGENTS.md for multi-agent support
- Pin Node 22 with strict engines, harden mermaid subgraph IDs (#2)
- Add version 0.1.0 to package.json (#5)

### Documentation

- Comprehensive README, AGENTS, ARCHITECTURE for OAuth, init container, UID, volumes
- Split one-time setup into copy-pasteable blocks
- Fix GHCR login to pipe token from .env
- Fix token setup and rotation instructions in README
- Fix refresh token lifetime in ARCHITECTURE.md (no expiry, not 7d)
- Add public repo portability constraint to AGENTS.md
- Clarify MCP Inspector requires running server, add two-terminal flow
