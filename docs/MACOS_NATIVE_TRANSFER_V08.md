# macOS file transfer: what I tried

This is the short record of the tests I ran on October 17, 2026, before building the file import and export. They cover reading one selected file, sending bytes to the sandboxed worker, and tying a transfer to a Touch ID approval. [The sandbox record](MACOS_SANDBOX_V08.md) explains the words XPC, host and worker. The longer versions of this file are in the Git history.

The results came from my own Mac. The tests used fixed or generated data, never a personal file. The finished import and export is described in [the operator transfer record](v0.8-operator-transfer.md).

## Reading the selected file

`mcp:mac-selected-snapshot` opens a macOS file panel, reads one generated file and reports only its size and SHA-256 hash.

- **First attempts failed to compile.** The code used `explicit_bzero`, which the macOS SDK I tested does not declare. Adding `strings.h` did not help, so I switched to Apple's `memset_s`. The macOS build in GitHub Actions now compiles this code and treats an undeclared function as an error.
- **`select` passed.** The hash and size matched the file.
- **`altered` passed.** The file was changed by one byte before the panel opened, and the changed hash was refused.

The helper opens the file without following links. It accepts only the exact test file, which must be a regular file of 1 to 2,000 bytes, owned by me, with no other hard links (second names for the same file).

`altered` changes the file before it is read. It does not show what happens if the file changes during the read.

## Sending bytes to the worker

`mcp:mac-xpc-transfer-receipt` sends 33 fixed bytes to a sandboxed worker, which calculates the hash again itself.

The first builds failed on a callback type, on memory-management settings and on a missing framework. After those fixes, all three modes passed:

- `valid`: matching bytes were accepted.
- `tamper`: changed bytes were refused, and the correct bytes still worked afterwards.
- `replay`: the same one-time code was refused the second time.

The worker kept used codes in memory only, so this did not protect against a replay after a restart. A later test with fixed data did refuse one after the worker restarted. It is in [the Keychain acceptance record](v0.8-security-acceptance.md). These programs also had no team signature, so the worker could not tell who was calling.

## Requiring signed programs on both sides

These tests used an Apple Development certificate from my Keychain.

- **`mcp:mac-xpc-signed-peers -- signed-valid`** passed: a host and a worker signed by the same team exchanged the test data.
- **`-- wrong-worker`** did not finish the first time. Signing failed before the check could run, so it proved nothing. I added `-- both`, which signs the app once and runs both checks. Both passed, and macOS returned its own code-signing error for the wrong worker.
- **`mcp:mac-xpc-inbound-signed`** passed: the worker accepted the right host and refused a second program from the same team with a different identifier. The refused message never reached the worker's code that reads messages.

Signing can make macOS ask for access to the signing key several times. That is permission for `codesign`. It is not an approval of the transfer.

## Touch ID inside the signed app

`mcp:mac-xpc-native-reviewed -- all` runs three separate reviews of a fixed test file. All three passed:

- **Expired:** refused before Touch ID appeared.
- **Approved:** after Touch ID, changed bytes were refused, the exact bytes were accepted once, and a repeat was refused.
- **Cancelled:** clicking Cancel meant nothing was sent.

I ran it again after adding one ID that covers the whole transaction. The worker also refused a changed ID, version, note name or one-time code.

macOS may shorten the text in the Touch ID prompt, so I can't assume the full hash was visible. The worker also trusts the signed host to have asked for Touch ID.

## Linking it to the audit log

I tested the link to the audit log with a simulated transfer first. The approval is used up before the bytes are checked, and a reservation is written to the log before anything is sent. A timeout or an unexpected answer is recorded as uncertain and is not retried. These checks run in the normal test suite and need no Mac prompts.

I then added `mcp:mac-xpc-native-reviewed -- handoff`, which passes a review from the Node controller to the signed app. **This file never had a result for plain `handoff`.** The later version, which signs the review with a Keychain key, did pass and is covered in [the Keychain acceptance record](v0.8-security-acceptance.md).

## Limits and what is still unproven

- **Distribution signing.** I used a local development certificate, not a Developer ID certificate, and nothing is notarized.
- **A file changing while it is read.** I have not shown full protection against that.
- **Recovery after a crash during a real import.** An unknown outcome stays unknown and may need checking by hand.
- **A trusted record of who approved.** Node holds the audit key, so the log cannot prove its own origin if Node or my account is compromised.
- **Transfers through MCP.** Importing and exporting files is a separate command that I run by hand. It is not an MCP tool, so an agent cannot reach it through the gateway.

## Apple references

- [Accessing files from the macOS App Sandbox](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox)
- [Requiring the same team on an XPC connection](https://developer.apple.com/documentation/xpc/xpc_connection_set_peer_team_identity_requirement%28_%3A_%3A%29)
