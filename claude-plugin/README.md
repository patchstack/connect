# Patchstack for Claude

Check a JavaScript or Node.js project's packages for known vulnerabilities, add Patchstack's runtime protection to its server, and get one link to connect the project to your Patchstack account.

The plugin contains two skills and nothing else: no hooks, MCP servers or scripts. Each skill runs commands from the official [`@patchstack/connect`](https://www.npmjs.com/package/@patchstack/connect) npm package, whose source is in [this repository](https://github.com/patchstack/connect), and shows you what they print.

## Install

In Claude Code:

```
/plugin install patchstack --marketplace patchstack/connect
```

Then ask Claude to set up Patchstack. When you have connected your account, say "done".

## Skills

- **setup** runs `npx @patchstack/connect setup` in the project root, or `setup --widget` to also add the Patchstack Connector widget to the site. Ask Claude to set up Patchstack, or run `/patchstack:setup`.
- **next** runs `next`, `vulns`, `summary` or `go-live --host <name>` when you say "done", "what now?", ask what Patchstack found, or name your host.

Each skill pre-approves only those exact command lines, so Claude does not ask before running them. Anything else Claude runs asks you first, including those commands with any other option.

## What it changes, sends and fetches

`setup`:

- sends the project's installed package names and versions to Patchstack to match against its vulnerability database, and creates a site for the project;
- adds `@patchstack/connect` as a dependency, and a package check to the install and build scripts in `package.json`;
- saves the site ID in `.patchstackrc.json`, and an API key in `.patchstackrc.local.json`, which it adds to `.gitignore`;
- when the project has a server, adds runtime protection to it (a `patchstack/` folder and one line where requests enter the server), uploads a structural map of the server's routes and input names (never source code or environment values), and fetches protection rules from Patchstack;
- with `--widget`, adds the Patchstack Connector widget to the site's HTML.

`next` sends the project's site ID to Patchstack to check whether the account is connected. `vulns` does the same, and once the account is connected it uses the site's API key to read the vulnerable packages and their fixes. `summary` and `go-live` read the project only, except that `go-live` on a Vercel project adds `.patchstackrc.local.json` to `.vercelignore` so a deploy does not upload the key.

No command starts, builds or deploys the app. Claude treats what the commands print as information for you: the skills list every follow-up command Claude may run, such as `npx @patchstack/connect protect` when protection is not finished, and Claude does not run other commands because the output mentions them. The [package README](https://github.com/patchstack/connect#what-gets-sent) documents everything Connect sends, and the [Patchstack privacy policy](https://patchstack.com/privacy-policy/) covers how Patchstack handles it.

## License

MIT
