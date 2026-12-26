# macOS App Sandbox and XPC: what I tried

This is the short record of how I got from a crashing sandbox test to a sandboxed worker for the MCP gateway. It covers October 13 to 17, 2026. The final results, dated October 19, are in [the native acceptance record](v0.8-final-native-acceptance.md). The older, longer versions of this file are in the Git history.

Unless I say otherwise, each result comes from my own Apple Silicon Mac and has not been repeated on another one. These tests used generated files only.

## Words used here

**XPC** is Apple's way for two programs on the same Mac to send each other messages. The **worker** is the sandboxed program that touches files. The **host** is the small program that passes requests to it. A **container** is the private folder macOS gives a sandboxed app.

## The goal

The Node gateway keeps the policy checks, the approvals and the audit log. A separate native worker does the file work inside the macOS App Sandbox, so it cannot read the audit keys or other files in my home folder, and cannot open network connections.

If macOS cannot enforce that, `MCP_SANDBOX=required` has to refuse to run. It must not fall back to the unsandboxed Node server.

Out of scope: someone with administrator access, kernel exploits, and other programs running under the same user account.

## Getting a sandboxed process to start

| Tried | Result |
| --- | --- |
| A single signed Swift program (`mcp:mac-probe`) | **Failed.** It stopped with `SIGTRAP` while macOS was setting up its sandbox, before any of my code ran. |
| The same Swift code inside an `.app` bundle (`mcp:mac-bundle-probe`) | **Passed** all three checks: it could not read a file in my home folder, could not reach a local TCP listener, and could write in its own container. |
| An XPC service inside a signed app (`mcp:mac-xpc-probe`) | **Passed** the same checks in a separate process, after two build errors: a wrong `-lxpc` linker flag and a wrong callback type. |

Putting the program in a bundle changed the result, but I never found out exactly why the single program crashed.

A blocked connection counts only when macOS returns `EACCES` or `EPERM`, its two "permission denied" errors. A refused connection, a timeout or a missing file is not proof of a sandbox.

## Connecting the worker to the gateway

I added one piece at a time. Each step passed before I started the next.

| Step | What passed |
| --- | --- |
| `mcp:mac-xpc-notes` | The worker wrote, read and removed a test note, and refused a path outside its folder. |
| `mcp:mac-xpc-node-bridge` | Node reached the worker through a small native host, using length-limited messages. A second write to the same name was refused. |
| `mcp:mac-xpc-durable` | A note stayed in the worker's own Documents folder between two separate host runs. |
| `mcp:mac-xpc-authority` | The worker reported its folder. Node refused the demo workspace and accepted only the matching folder. |
| `mcp:mac-xpc-mcp-acceptance` | Real MCP requests in the 2025 protocol went through policy, approval, the worker and the audit log. |
| `mcp:mac-xpc-mcp-modern` | The same path worked with the 2026-07-28 protocol, including refusing an unknown version and missing metadata. |

The last two steps ran with `MCP_SANDBOX=off`. The first four did not go through the gateway, so that setting did not apply. All six used only `bbx-test-*.txt` notes.

## Crashes and cancellation

| Test | What happened |
| --- | --- |
| The host hangs before writing | No note was created. The audit log recorded `MCP_OUTCOME_UNKNOWN`. |
| The host dies after the note is saved | The client got an error, the note was there, and the log recorded `MCP_OUTCOME_UNKNOWN`. |
| The worker exits after saving but before replying | The same outcome. A worker with a new process ID answered the next request. |
| The client cancels after the note is saved | The host was stopped, the note stayed, and the outcome was recorded as unknown. |
| The client cancels while the worker is busy | The test worker noticed the lost connection and did not write the note. I ran this with both protocols. |

`MCP_OUTCOME_UNKNOWN` means the gateway cannot tell whether the write happened. It does not mean the write was undone.

The commands, in order, are `mcp:mac-xpc-faults` for the first two rows, `mcp:mac-xpc-service-failure`, `mcp:mac-xpc-cancellation`, and the same command with `-- --during`.

The last test works because that test worker checks for a lost connection during a deliberate delay. macOS does not stop a worker that is already running just because the connection closes.

All of these tests used separate builds with the fault added on purpose. I have not repeated every one on the worker that is now installed for `MCP_SANDBOX=required`.

## Checking who is on the other end

Apple can require both sides of an XPC connection to be signed by the same developer team. The first and third tests below used programs with no team signature, so the right result was a refusal. The second checks something else: that the sandbox still blocks the real worker code.

- **Host checking the worker** (`mcp:mac-xpc-peer-negative`): the worker, which had no team signature, was refused.
- **Worker source under the sandbox** (`mcp:mac-xpc-notes-isolation`): the first run failed because my test expected a field the helper did not send. After I fixed the helper, a test build of the real worker source was denied the home folder file and the local connection.
- **Worker checking the host** (`mcp:mac-xpc-inbound-peer-negative`): two runs failed before one passed. In the first, the host quit before the worker was ready, and the test had also replaced a worker that was already running. In the second, the worker had exited by the time I checked it. The passing run used separate app bundles and kept the worker alive for a few seconds. The refused host's message never reached the worker's code that reads messages.

The tests with real development signatures came later, on October 17. They are in [the transfer record](MACOS_NATIVE_TRANSFER_V08.md).

I also wrote `mcp:mac-signer-trust`, which checks an app signed for distribution with a Developer ID certificate. I had no such certificate, so it has never been tried on an app that should pass.

## Touch ID and the file panel

- **General sign-in prompt** (`mcp:mac-operator-auth`): `probe` and `approve` passed. The first `cancel` run came back as a successful sign-in, so it failed. That prompt can also accept an Apple Watch or a password, and the output could not show what had approved it. I ran it again, clicked Cancel, and it passed.
- **Touch ID only**: I added `touchid-probe`, `touchid-approve` and `touchid-cancel` to the same command. I have no separate recorded results for those three.
- **Touch ID tied to one review** (`mcp:mac-transfer-touchid`): approving used the review once. Cancelling denied it, and it could not be used afterwards. This shows that a fingerprint enrolled on the Mac was used. It does not show which person approved.
- **File panel** (`mcp:mac-native-picker`): cancelling passed. The first `select` run was refused as being outside the test folder. It compared path text, and macOS can show the same temporary folder under two paths, though the output did not prove that was the reason. After I changed the check to compare the file itself, `select` passed. `reject-other` also passed: choosing the wrong test file was refused.

## Approving a transfer

I built the review rules before connecting any file access:

- A review covers one exact operation, note name, size and SHA-256 hash, and it expires.
- An approval works once. A failed attempt still uses it up, and restarting the server drops all approvals.
- The dashboard's transfer routes are off by default. When they are on, a decision also needs a separate check supplied by the application. Without that check the server answers 403.

I added that last rule because the first version relied only on the request's origin. An origin check helps against other websites, but it does not show who made the decision.

Only my automated tests supply that check so far. It is not connected to Touch ID, and approving a review in the dashboard does not move a file.

## Limits and what is still unproven

- **Distribution signing.** Nothing here is signed with a Developer ID or notarized.
- **The Node gateway.** It runs outside the sandbox.
- **Stopping a busy worker.** Only the test worker described above gives up when its connection closes.
- **Same-user programs.** A program running under my account is outside what these checks cover.
- **General file transfer.** The worker handles small test notes. It is not a general document service.

Interrupted tests can leave small `bbx-test-*` notes in a worker's container under `~/Library/Containers`. The installed worker has no cleanup command, so its tests can leave notes even when they pass. Delete those by hand. macOS may also keep the containers themselves. The scripts do not delete containers.

Later work changed two things: `MCP_SANDBOX=required` now works on my Mac with an installed app signed for development, and a separate command can import and export one chosen text file of up to 2,000 bytes. Both are covered in [the native acceptance record](v0.8-final-native-acceptance.md).

## Apple references

- [Configuring the macOS App Sandbox](https://developer.apple.com/documentation/xcode/configuring-the-macos-app-sandbox)
- [Discovering and diagnosing App Sandbox violations](https://developer.apple.com/documentation/security/discovering-and-diagnosing-app-sandbox-violations)
- [Creating XPC services](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingXPCServices.html)
- [Requiring the same team on an XPC connection](https://developer.apple.com/documentation/xpc/xpc_connection_set_peer_team_identity_requirement%28_%3A_%3A%29)
- [Cancelling an XPC connection](https://developer.apple.com/documentation/xpc/xpc_connection_cancel%28_%3A%29)
- [Device owner authentication](https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthentication)
