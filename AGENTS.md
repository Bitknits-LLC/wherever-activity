# wherever-activity — notes for agents

Cloudflare Worker that receives Wherever's outbound webhooks and serves the
listening history; see `README.md`. Test with `pnpm test`.

## Cross-repo work

This is one of the Wherever repos. Work that spans repos goes through Orca
orchestration: a coordinator plans the change, pins each cross-repo contract in
its owner's design doc, and starts one Orca worker per affected repo, each in its
own Orca worktree. The shared guide, with the repo table, the cross-repo
contracts and the order to ship in, is `dev-docs/guides/Cross-Repo-Orchestration.md`
in wherever-ios: locally
`~/XcodeProjects/WhereverAudio/dev-docs/guides/Cross-Repo-Orchestration.md`, on
GitHub
<https://github.com/Bitknits-LLC/wherever-ios/blob/main/dev-docs/guides/Cross-Repo-Orchestration.md>.
Read it before starting work in another repo.

- The main checkouts of the Wherever repos, this one's included
  (`~/Code/wherever-activity`), are the user's. Never edit, commit in, or switch
  the branch of a checkout your session was not started in; make changes in a
  worktree.
- Started as an Orca worker in this repo: this file governs how you work. Edit
  only this repo, and ask your coordinator about anything your spec leaves open.
- The webhook payloads are owned by the PWA (`src/lib/webhooks/` in
  `wherever`). A receiver that accepts a new schema version merges before the
  PWA emits it.
- In a fresh worktree: `pnpm install`.
