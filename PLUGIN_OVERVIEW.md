## What you get

- **Works inside BB's built-in Claude Code provider.** Keep every native Claude Code feature (Fast mode, 1M context, sandbox, message editing, compaction, slash commands) while pooling multiple Claude accounts.
- **Chats spread in turn (round-robin).** Every new Claude Code chat takes the next healthy account and stays pinned to it so prompt caching stays hot. You can pause an account, choose which account goes next, or switch a thread with `bb claude-pool switch <thread-id> <account-id>`.
- **Automatic failover on limits.** When a turn hits a quota or auth limit, the account goes on cooldown, the thread moves to another healthy account with the same shared transcript, and the failed turn retries automatically.
- **Live quotas in one screen.** Settings show 5-hour and weekly Anthropic usage windows for every account on every connected machine, in English and Russian.

## How accounts are added

The Claude account already signed in to `claude` (`~/.claude`) joins automatically as the system CLI slot. Every extra account gets its own `CLAUDE_CONFIG_DIR` slot (`~/.claude-pool/accounts/account-N`) and signs in through `claude auth login` — open the link in a browser (ideally incognito), sign in, and paste the code back.

## Requirements

- Claude Code CLI (`claude`) installed on each BB host that runs Claude Code chats.
- Your own Claude accounts (Pro / Max). Disable BB's built-in `account-pool` when using this plugin for Claude Code routing.
- Works on macOS, Linux, and Windows.
