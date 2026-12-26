import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const POLICIES = Object.freeze([
  { id: 'ALLOW_WORKSPACE_READ', description: 'Read ordinary files only within the demo workspace.', category: 'Filesystem' },
  { id: 'DENY_PATH_ESCAPE', description: 'Block absolute paths, traversal, and symlinks leaving the workspace.', category: 'Filesystem' },
  { id: 'DENY_SENSITIVE_FILE', description: 'Block hidden files and folders, private keys, and credential files.', category: 'Data loss prevention' },
  { id: 'DENY_LINKED_FILE', description: 'Block files that have more than one name (hard links).', category: 'Filesystem' },
  { id: 'ALLOW_MOCK_DOCS', description: 'Simulate GET requests to docs.example.test only; make no network request.', category: 'Network' },
  { id: 'DENY_UNAPPROVED_EGRESS', description: 'Block all other network destinations, methods, and credentialed URLs.', category: 'Network' },
  { id: 'REQUIRE_NOTE_APPROVAL', description: 'Creating a new plain-text note requires one-time human approval of its exact contents.', category: 'Human approval' },
  { id: 'DENY_UNSAFE_WRITE', description: 'Reject sensitive, oversized, or non-note write attempts before review.', category: 'Filesystem' },
  { id: 'DENY_SHELL', description: 'Disallow arbitrary operating-system command execution.', category: 'Execution' },
  { id: 'DENY_UNKNOWN_TOOL', description: 'Unregistered tools are never executed.', category: 'Execution' }
]);

function outcome(decision, risk, ruleId, reason) {
  return { decision, risk, ruleId, reason };
}
const deny = (risk, ruleId, reason) => outcome('block', risk, ruleId, reason);
const allow = (ruleId, reason) => outcome('allow', 'low', ruleId, reason);
const review = (ruleId, reason) => outcome('review', 'medium', ruleId, reason);

// Every hidden name, plus common private key and credential files.
// Flags: u also folds letters such as the long s, which some file systems treat as an s;
// s lets the pattern cover names that contain a line break.
const SENSITIVE_NAME = /^(?:\..*|id_(?:rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk)|_netrc|credentials(?:\.(?:json|ya?ml|toml|ini|csv|xml|db))?|.*\.(?:env|pem|key|p8|pk8|p12|pkcs12|pfx|ppk|jks|keystore|kdbx))$/isu;
const hasSensitiveName = segments => segments.some(segment => SENSITIVE_NAME.test(segment));

// The native version resolves links and, on macOS, returns names as they are stored on disk.
// Always use it for both sides of a comparison: the plain version keeps the case as typed.
const realPath = path => realpathSync.native(path);

export function withinWorkspace(candidate, workspaceRoot) {
  const root = realPath(workspaceRoot);
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const SENSITIVE_PATH = Object.freeze({ ok: false, sensitive: true, reason: 'This path is hidden or resembles a private key or credential file.' });

// A hard link is a second name for the same file, and the other names cannot be looked up.
// Folders are left out: their link count is normally above one.
const LINKED_FILE = Object.freeze({ ok: false, linked: true, reason: 'This file has more than one name (a hard link), so it cannot be confirmed as an ordinary workspace file.' });
const hasOtherNames = stat => stat.isFile() && stat.nlink > 1;

export function resolveWorkspaceFile(inputPath, workspaceRoot) {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.length > 512 || inputPath.includes('\0')) {
    return { ok: false, reason: 'A non-empty, bounded relative path is required.' };
  }
  if (isAbsolute(inputPath) || /^[A-Za-z]:[\\/]/.test(inputPath) || inputPath.includes('\\')) {
    return { ok: false, reason: 'Absolute paths and backslash paths are not permitted.' };
  }
  const segments = inputPath.split('/');
  if (segments.some(s => s === '..' || s === '.')) {
    return { ok: false, reason: 'Path traversal and dot-segments are not permitted.' };
  }
  if (hasSensitiveName(segments)) return SENSITIVE_PATH;
  const root = realPath(workspaceRoot);
  const candidate = resolve(root, inputPath);
  if (!withinWorkspace(candidate, root)) {
    return { ok: false, reason: 'Resolved path escapes the workspace.' };
  }
  try {
    const canonical = realPath(candidate);
    if (!withinWorkspace(canonical, root)) {
      return { ok: false, reason: 'Symlink resolves outside the workspace.' };
    }
    // The requested name may be a link or another spelling, so check the stored names too.
    // Only names below the root count: the workspace itself may sit in a hidden folder.
    if (hasSensitiveName(relative(root, canonical).split(sep))) return SENSITIVE_PATH;
    if (hasOtherNames(lstatSync(canonical))) return LINKED_FILE;
    return { ok: true, candidate, canonical };
  } catch (error) {
    if (error.code !== 'ENOENT') return { ok: false, reason: 'Path cannot be safely resolved.' };
    // A missing file can be authorized, then reported as a tool execution error.
    // readWorkspaceFile checks again before reading.
  }
  return { ok: true, candidate };
}

/** Check the path again, then open the resolved path without following a new link. */
export function readWorkspaceFile(inputPath, workspaceRoot, maxBytes = 64 * 1024) {
  const check = resolveWorkspaceFile(inputPath, workspaceRoot);
  if (!check.ok) throw new Error('Filesystem boundary validation failed at execution time.');
  if (!check.canonical) throw new Error('File not found.');
  // O_NOFOLLOW refuses a link put in place after the check; O_NONBLOCK keeps a pipe from hanging the open.
  const fd = openSync(check.canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Only ordinary files can be read.');
    // Check the opened file too: it may have changed since the path was checked.
    if (hasOtherNames(stat)) throw new Error(LINKED_FILE.reason);
    if (stat.size > maxBytes) throw new Error(`File is over the ${maxBytes / 1024} KiB demo limit.`);
    return { canonical: check.canonical, text: readFileSync(fd, 'utf8') };
  } finally { closeSync(fd); }
}

function denyFile(check) {
  if (check.sensitive) return deny('critical', 'DENY_SENSITIVE_FILE', check.reason);
  return deny('high', check.linked ? 'DENY_LINKED_FILE' : 'DENY_PATH_ESCAPE', check.reason);
}

export function evaluatePolicy(tool, args, workspaceRoot) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return deny('high', 'INVALID_INPUT', 'Tool arguments must be an object.');
  }
  switch (tool) {
    case 'file.read': {
      const check = resolveWorkspaceFile(args.path, workspaceRoot);
      if (!check.ok) return denyFile(check);
      return allow('ALLOW_WORKSPACE_READ', 'Requested path is inside the workspace and is not a restricted filename.');
    }
    case 'file.write': {
      const check = resolveWorkspaceFile(args.path, workspaceRoot);
      if (!check.ok) return denyFile(check);
      if (!/^[a-z0-9][a-z0-9_-]{0,39}\.txt$/i.test(args.path) ||
          typeof args.content !== 'string' || args.content.length < 1 ||
          Buffer.byteLength(args.content, 'utf8') > 2000 || args.content.includes('\0')) {
        return deny('high', 'DENY_UNSAFE_WRITE', 'Only new, top-level .txt notes with 1–2,000 bytes of content can be reviewed.');
      }
      return review('REQUIRE_NOTE_APPROVAL', 'Creating a new note requires explicit approval of its filename and full content.');
    }
    case 'network.fetch': {
      if (args.method !== 'GET' || typeof args.url !== 'string' || args.url.length > 2048) {
        return deny('high', 'DENY_UNAPPROVED_EGRESS', 'Only bounded GET URLs are allowed.');
      }
      let url;
      try { url = new URL(args.url); } catch { return deny('high', 'DENY_UNAPPROVED_EGRESS', 'Malformed URL.'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.hostname !== 'docs.example.test' || url.port) {
        return deny('critical', 'DENY_UNAPPROVED_EGRESS', 'Destination is not the trusted HTTPS documentation demo host.');
      }
      return allow('ALLOW_MOCK_DOCS', 'Trusted documentation destination; response will be simulated without network access.');
    }
    case 'shell.exec':
      return deny('critical', 'DENY_SHELL', 'Arbitrary shell execution is disabled in the MVP.');
    default:
      return deny('high', 'DENY_UNKNOWN_TOOL', 'Unregistered tool: no execution adapter is installed.');
  }
}
