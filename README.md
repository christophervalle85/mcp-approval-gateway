# MCP Approval Gateway

A local gateway that sits between an AI agent and its tools. It checks each tool call against fixed rules, asks a person before anything is written, and records every decision in a log that shows tampering.

[![CI](https://github.com/christophervalle85/mcp-approval-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/christophervalle85/mcp-approval-gateway/actions/workflows/ci.yml)

![The dashboard with one request waiting for approval. It shows the file name and exact content, with Deny and Approve buttons. Below are requests that were blocked, such as reading .env and running a shell command.](docs/images/dashboard.png)

## Try it

You need [Node.js](https://nodejs.org) 22 or newer. There is nothing else to install and no account or API key.

```bash
git clone https://github.com/christophervalle85/mcp-approval-gateway.git
cd mcp-approval-gateway
npm start
```

Open http://localhost:4317, go to **Try it** and choose **Run the demo**. It sends a set of safe and unsafe requests, and **Activity** shows which were allowed, which were blocked, and the rule behind each decision.

To see an approval, keep the server running and use a second terminal:

```bash
npm run mcp:approval
```

A request to create a note appears under **Requests**. The file is written only if you approve it within 90 seconds.

The [case study](http://localhost:4317/showcase) walks through six example decisions step by step while the server is running.

## How it works

```text
AI agent or MCP client
          |
          v
    Policy check
          |
          +-- blocked --------> refused, the tool never runs
          |
          +-- needs approval -> a person sees the exact content
          |                       approved once -> the tool runs
          |                       denied or expired -> refused
          |
          +-- allowed --------> the tool runs

Every decision is written to the audit log.
```

| Request | Decision |
| --- | --- |
| Read an ordinary file in the demo workspace | Allowed |
| Create a new `.txt` note | Needs approval of the exact name and content |
| Read hidden files such as `.env`, or key and credential files such as `id_rsa`, `.pem` and `credentials.json` | Blocked |
| Leave the workspace with `..`, absolute paths or symlinks | Blocked |
| Read a file that has more than one name (a hard link) | Blocked |
| Run a shell command, or use an unknown tool | Blocked |

- **One approval, one action.** An approval covers the file name and content that were shown. It can't be reused or changed afterwards.
- **A log that shows tampering.** Each entry is linked to the one before it with an HMAC, a keyed checksum. If the log has been edited or cut short, guarded tools stop running.
- **Crash recovery.** If the process stops halfway through a log entry, a restart repairs only that exact entry. When an outcome can't be known, it is recorded as uncertain.
- **Two MCP versions.** The gateway accepts the 2025-11-25 and 2026-07-28 protocols for its two tools, `read_note` and `write_note`.

## Use it with a local model

The dashboard can also run a real model through [Ollama](https://ollama.com/download). The download is a few gigabytes.

```bash
ollama pull qwen3:4b-instruct
npm start
```

Open **Try it**, pick an example and choose **Send to the agent**. Results vary by model. The automated tests use a simulated model.

## Extra isolation

Policy checks alone don't stop a program that avoids the gateway. Two optional modes also restrict the process that handles the files:

- **Linux:** `MCP_SANDBOX=required` runs it inside Bubblewrap, with no network and write access only to the demo workspace. It refuses to start if the sandbox isn't available. See the [setup guide](docs/SANDBOX_AUDIT.md).
- **macOS:** an experimental signed worker runs inside Apple's App Sandbox and handles small test notes only. It was tested on one development Mac in October 2026 and is not a packaged release. See the [test record](docs/v0.8-final-native-acceptance.md).

## Limits

This is a personal project, not a production security product.

- It only sees calls sent through it. An agent with another route to your files is not covered.
- The dashboard has no login. Keep it on your own machine.
- A program running under your own user account could read the log's signing key.
- Web requests in the demo are simulated.

The full list is in the [security notes](docs/SECURITY.md).

## Tests

```bash
npm test
```

The tests cover blocked requests, approvals, log tampering, several processes writing at once, and recovery after a crash. GitHub Actions also tests against the official MCP client and compiles the macOS code. GitHub's Linux machines may block Bubblewrap, so that job can confirm the refusal without a full sandbox run.

## Find your way around

| Path | What it holds |
| --- | --- |
| `src/` | Policy rules, approvals, gateway, audit log and local server |
| `public/` | Dashboard and case study |
| `native/macos/` | Experimental macOS sandbox worker |
| `examples/` | Demo clients and macOS experiments |
| `tests/` | Automated tests |
| `docs/` | [Gateway](docs/MCP_GATEWAY.md), [audit log](docs/AUDIT_TRUST.md), [sandboxing](docs/SANDBOX_AUDIT.md) and [security](docs/SECURITY.md) guides |

## License

[MIT](LICENSE)
