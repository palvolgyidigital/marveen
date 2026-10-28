#!/usr/bin/env tsx
// Thin CLI over src/graph-mail.ts, for operating the scoped M365 mailbox by
// hand (smoke test, quick read, one-off send) without writing code.
//
//   tsx scripts/graph-mail.ts verify
//   tsx scripts/graph-mail.ts list [--unread] [--top N] [--folder inbox|sentitems] [--since 2h|30m|3d|ISO]
//   tsx scripts/graph-mail.ts read --id <id from list> [--html]
//   tsx scripts/graph-mail.ts headers --id <messageId> [--json]
//   tsx scripts/graph-mail.ts send --to a@b.hu[,c@d.hu] --subject "..." --body "..." [--cc ...] [--html] [--attach FILE ...]
//                                  [--signature hu|en] [--reply-to <id>]
//
// --signature hu|en (PDB fork, Marci 2026-12-07: our bilingual version, not
// upstream's single house signature): --body is plain text; it appends the
// OFFICIAL PDB signature (store/email-signatures/hu-tight.html or
// en-tight.html) and attaches its logo (hu-logo.png / en-logo.png) INLINE, so
// the letter carries the image instead of hot-linking it. It implies --html
// and may not be combined with it. Use it for every letter Pedro signs
// himself; a company-voice marketing letter has its own signature (see the
// pdb-html-email-send skill).
// --reply-to: answer that message of this mailbox in its own conversation
// (Graph /reply). The original is read first (src/mail-reply.ts): every --to
// and --cc must be one of its participants, its Reply-To (else From) must be
// among them, and the subject is the one Graph sets, "RE: <original subject>".
// That is the subject the gates read and the approval binds; --subject may be
// left out, and a different one is refused.
//   tsx scripts/graph-mail.ts send --to a@b.hu --subject "..." --body - < /abs/path/body.html
//
// `--body -` takes the body from stdin. HTML bodies MUST go this way: an inline
// `--body '<p>..'` trips the outgoing-copy-gate, which reads the `<p>` as a shell
// redirect and refuses the send as uninspectable.
//
// --attach does NOT take an arbitrary path. The file must sit inside the
// attachment drop directory (GRAPH_MAIL_ATTACH_DIR, default
// <repo>/store/mail-attachments); anything outside it is refused. Putting a
// file there is the deliberate act that authorises sending it.
//
// Credentials come from the gitignored store/.m365-innova-credentials file (override
// with MARVEEN_MAIL_CREDS). Send is intentionally CLI-explicit; the sub-agent
// email-send-gate hook still applies to any programmatic use elsewhere.
//
// `send` runs scripts/hooks/sender_check.py on the exact letter it delivers
// (recipients, subject + body, render mode, the attachment's sha256) twice:
// `--precheck` first (decides, consumes nothing; with --reply-to it runs after
// the original is read for the reply bounds), then, once ensureToken() has
// minted the Graph token, the full check right before sendMail
// (APPROVALPRECHECK1122: a token failure no longer burns a level-2 approval).
// The checks: the email_send level (level 1 refuses, level 2 needs the
// approval of THIS envelope or a live standing recipient, level 3 sends) and,
// when the install turned it on, the verified-recipient ledger. A refusal is
// exit 3 with the reason on stderr. `--flag value` and `--flag=value` are both
// read.

// Only the calls every subcommand shares are imported statically. read
// (getMessage) and headers (getMessageHeaders, classifyAutomated) load their modules
// on use, so a plain send needs nothing beyond ensureToken + sendMail -- which
// is also what the shipped sender-check test's stub transport provides.
import { ensureToken, listMessages, sendMail, verifyAccess, type InlineImage } from '../src/graph-mail.js'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { basename, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SIGNATURE_DIR = resolve(REPO_ROOT, 'store', 'email-signatures')
// The checked-in signature HTML carries a FIXED cid; every message needs its own,
// so the placeholder is swapped for a fresh contentId at send time. Hard-coding the
// old value here is deliberate: if the signature file is ever re-exported with a
// different cid, the build below throws instead of silently sending a broken image.
const SIGNATURE_CID_PLACEHOLDER = 'cid:8ed1c134-9039-4487-97b0-d6ee4fac2557'

/** Build the HTML body + inline logo for an official-signature letter (--signature hu|en). */
function withSignature(lang: string, body: string): { content: string; inlineImages: InlineImage[] } {
  if (lang !== 'hu' && lang !== 'en') {
    console.error(`unknown --signature "${lang}" (use hu or en)`)
    process.exit(2)
  }
  const html = readFileSync(resolve(SIGNATURE_DIR, `${lang}-tight.html`), 'utf8')
  if (!html.includes(SIGNATURE_CID_PLACEHOLDER)) {
    console.error(`signature ${lang}-tight.html no longer contains the expected cid placeholder -- refusing to send a broken logo`)
    process.exit(2)
  }
  const cid = randomUUID()
  const logo = readFileSync(resolve(SIGNATURE_DIR, `${lang}-logo.png`))
  // The body arrives as plain text on the command line (that is what the approval
  // gate can read and hash); turn its line breaks into HTML ones, nothing more.
  const escaped = body
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')
  return {
    content: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222;line-height:1.45">${escaped}</div><br>${html.replace(SIGNATURE_CID_PLACEHOLDER, `cid:${cid}`)}`,
    // Sent through sendMail's inlineImages: the same Graph fileAttachment with
    // isInline + contentId, kept apart from the --attach list so neither can
    // shadow the other (ATTACHDUPE925).
    inlineImages: [{ cid, name: `${lang}-logo.png`, contentType: 'image/png', contentBytes: logo.toString('base64') }],
  }
}

/** --since 2h / 30m / 3d, or an ISO timestamp. */
function parseSince(raw: string): string {
  const m = /^(\d+)([mhd])$/.exec(raw)
  if (m) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd']
    return new Date(Date.now() - Number(m[1]) * unit).toISOString()
  }
  const t = new Date(raw)
  if (Number.isNaN(t.getTime())) throw new Error(`graph-mail: cannot read --since ${raw} (use 2h, 30m, 3d or ISO)`)
  return t.toISOString()
}

/**
 * Resolve --attach against the attachment drop directory and refuse anything
 * outside it. Symlinks are resolved first (realpath on both sides), so a link
 * planted inside the directory cannot reach out of it, and the separator on
 * the prefix check keeps a sibling like `<dir>-evil` from matching.
 */
function readAttachment(rawPath: string): { name: string; contentBytes: string } {
  const dir = realpathSync(
    resolve(process.env.GRAPH_MAIL_ATTACH_DIR ?? resolve(REPO_ROOT, 'store/mail-attachments')),
  )
  let file: string
  try {
    file = realpathSync(resolve(dir, rawPath))
  } catch {
    throw new Error(`graph-mail: attachment not found: ${rawPath}`)
  }
  if (file !== dir && !file.startsWith(dir + sep)) {
    throw new Error(
      `graph-mail: refusing to attach a file outside the drop directory.\n` +
        `  requested: ${file}\n  allowed:   ${dir}\n` +
        'Copy the file into the drop directory (or set GRAPH_MAIL_ATTACH_DIR) and retry.',
    )
  }
  if (!statSync(file).isFile()) {
    throw new Error(`graph-mail: attachment is not a regular file: ${file}`)
  }
  return { name: basename(file), contentBytes: readFileSync(file).toString('base64') }
}

// The FIRST `--name value` or `--name=value`. The `=` form used to be ignored,
// while the main agent's hook reads it: `--cc=x@example.com` was anchored there and
// silently dropped here.
function flag(name: string): string | undefined {
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (args[i] === `--${name}`) return args[i + 1]
    if (args[i].startsWith(`--${name}=`)) return args[i].slice(name.length + 3)
  }
  return undefined
}

/**
 * Every occurrence of a repeatable flag, in order. `--attach` used to be
 * single-valued because `flag()` returns the FIRST match, so a second
 * `--attach` was silently dropped -- the letter went out with one file and
 * nothing said the rest were missing. Marci asked for per-file attachments
 * (2026-10-20), and a zip is not the same artefact for the reader.
 */
function flags(name: string): string[] {
  const out: string[] = []
  const argv = process.argv
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined) out.push(argv[i + 1])
  }
  return out
}
function has(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

// The interpreters the sender-side check may run under, by ABSOLUTE path (the
// Linux system python first, then the two macOS Homebrew prefixes), never
// resolved from PATH, and in isolated mode (-I) with every PYTHON* variable
// stripped: otherwise a `PATH=/x` or `PYTHONPATH=/x` prefix in front of the
// send could swap in a "check" that always passes.
const TRUSTED_PYTHONS = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']
function trustedPython(): string | null {
  for (const p of TRUSTED_PYTHONS) {
    try {
      if (statSync(p).isFile()) return p
    } catch { /* not there, try the next one */ }
  }
  return null
}
function envWithoutPython(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith('PYTHON')) env[k] = v
  }
  return env
}

/**
 * Run scripts/hooks/sender_check.py on the letter; exit 3 unless it says send.
 * precheck: the pre phase (`--precheck`), which consumes nothing.
 */
function senderCheckOrExit(letter: Record<string, unknown>, precheck = false): void {
  const python = trustedPython()
  if (!python) {
    console.error('graph-mail: KULDES MEGTAGADVA -- nincs megbizhato python3 a kuldo-oldali ellenorzeshez ' +
      `(keresve: ${TRUSTED_PYTHONS.join(', ')}); a PATH-bol nem keresunk, fail-closed.`)
    process.exit(3)
  }
  const args = ['-I', resolve(REPO_ROOT, 'scripts', 'hooks', 'sender_check.py'), ...(precheck ? ['--precheck'] : [])]
  const r = spawnSync(python, args,
    { input: JSON.stringify(letter), encoding: 'utf-8', timeout: 60_000, env: envWithoutPython() })
  const said = (r.stderr || '').trim()
  if (r.status !== 0) {
    console.error(`graph-mail: KULDES MEGTAGADVA -- ${said || (r.error ? String(r.error) : `exit ${r.status}`)}`)
    process.exit(3)
  }
  if (said) console.error(said)
}

/** #2838: after a delivered send, one mail_sent row in the action log (sender_check.py --sent). Never exits: the
 *  mail is already out, so a failed log write is only reported. Graph's sendMail returns no message id. */
function recordSent(letter: Record<string, unknown>): void {
  const python = trustedPython()
  if (!python) { console.error('graph-mail: action-log row not written (no trusted python3)'); return }
  const r = spawnSync(python, ['-I', resolve(REPO_ROOT, 'scripts', 'hooks', 'sender_check.py'), '--sent', 'graph'],
    { input: JSON.stringify(letter), encoding: 'utf-8', timeout: 30_000, env: envWithoutPython() })
  if (r.error) console.error(`graph-mail: action-log row not written (${r.error.message})`)
  if ((r.stderr || '').trim()) console.error(r.stderr.trim())
}

async function main(): Promise<void> {
  const cmd = process.argv[2]
  switch (cmd) {
    case 'verify': {
      const r = await verifyAccess()
      console.log(`OK -- reachable mailbox: ${r.mailbox}`)
      break
    }
    case 'list': {
      const msgs = await listMessages({
        top: flag('top') ? Number(flag('top')) : undefined,
        folder: flag('folder'),
        unreadOnly: has('unread'),
        since: flag('since') ? parseSince(flag('since')!) : undefined,
      })
      if (msgs.length === 0) {
        console.log('(no messages)')
        break
      }
      for (const m of msgs) {
        const from = m.from?.emailAddress?.address ?? '?'
        const when = m.receivedDateTime ?? ''
        const unread = m.isRead === false ? '● ' : '  '
        const clip = m.hasAttachments ? ' [melleklet]' : ''
        // The id is printed because it is the only handle `read` and `headers`
        // accept, and Graph does not expose any shorter one.
        console.log(
          `${unread}${when}  ${from}${clip}\n    ${m.subject ?? '(no subject)'}\n    ${m.bodyPreview ?? ''}\n    id: ${m.id}\n`,
        )
      }
      break
    }
    case 'read': {
      const id = flag('id')
      if (!id) {
        console.error('read requires --id (from list)')
        process.exit(2)
      }
      const { getMessage } = await import('../src/graph-mail.js')
      const m = await getMessage(id, !has('html'))
      const addr = (xs?: Array<{ emailAddress?: { address?: string } }>) =>
        (xs ?? []).map((x) => x.emailAddress?.address ?? '?').join(', ')
      const header = [
        `From: ${m.from?.emailAddress?.name ?? ''} <${m.from?.emailAddress?.address ?? '?'}>`,
        `To: ${addr(m.toRecipients)}`,
        ...(m.ccRecipients?.length ? [`Cc: ${addr(m.ccRecipients)}`] : []),
        `Date: ${m.receivedDateTime ?? ''}`,
        `Subject: ${m.subject ?? ''}`,
        `Id: ${m.id}`,
        `Message-ID: ${m.internetMessageId ?? ''}`,
        `Conversation: ${m.conversationId ?? ''}`,
        ...(m.hasAttachments ? ['Attachments: yes'] : []),
      ]
      console.log(`${header.join('\n')}\n\n${m.body?.content ?? ''}`)
      break
    }
    case 'headers': {
      const id = flag('id')
      if (!id) {
        console.error('headers requires --id <messageId> (take it from the `list` output)')
        process.exit(2)
      }
      const { getMessageHeaders, classifyAutomated } = await import('../src/graph-mail.js')
      const headers = await getMessageHeaders(id)
      const verdict = classifyAutomated(headers)
      if (has('json')) {
        console.log(JSON.stringify({ headers, verdict }, null, 2))
        break
      }
      if (headers.length === 0) {
        console.log('(no internet headers -- draft, or an item not received over SMTP)')
      }
      for (const h of headers) console.log(`${h.name}: ${h.value}`)
      console.log(
        `\nautomated: ${verdict.automated ? 'yes' : 'no'}` +
          (verdict.reasons.length > 0 ? `\n  ${verdict.reasons.join('\n  ')}` : ''),
      )
      break
    }
    case 'send': {
      const attachPaths = flags('attach')
      const attachments = attachPaths.length ? attachPaths.map(readAttachment) : undefined
      const to = flag('to')
      const replyToId = flag('reply-to')
      const typedSubject = flag('subject')
      // `--body -` reads the body from stdin. That is the ONLY way to send an HTML
      // letter through this CLI: the outgoing-copy-gate scans the command text for a
      // single `<` and takes what follows for a redirect target, so an inline
      // `--body '<p>...'` is refused with "a torzs-fajl nem olvashato (p: ...)".
      // With `--body - < /abs/path/body.html` the gate reads the very file the CLI
      // sends, which is what it wants to inspect. Measured 2026-09-10.
      const bodyFlag = flag('body')
      const body = bodyFlag === '-' ? readFileSync(0, 'utf-8') : bodyFlag
      if (!to || (!typedSubject && !replyToId) || body === undefined) {
        console.error('send requires --to, --subject and --body (--subject may be left out with --reply-to)')
        process.exit(2)
      }
      if (has('signature') && has('html')) {
        console.error('--signature builds the HTML from a plain-text --body; do not combine it with --html')
        process.exit(2)
      }
      // Read (and validated) before the check, so a missing file or a wrong
      // language refuses before any approval is touched.
      const signed = has('signature') ? withSignature(flag('signature') ?? '', body) : undefined
      const toList = to.split(',').map((a) => a.trim()).filter(Boolean)
      const ccRaw = flag('cc')
      const ccList = ccRaw?.split(',').map((a) => a.trim()).filter(Boolean) ?? []
      // A threaded reply: bounded by the original, before the check and the send.
      let subject = typedSubject ?? ''
      if (replyToId) {
        const { getMessage } = await import('../src/graph-mail.js')
        const { checkReply, replySubject } = await import('../src/mail-reply.js')
        const orig = await getMessage(replyToId, true)
        const why = checkReply(orig, toList, ccList, typedSubject)
        if (why) {
          console.error(`graph-mail: KULDES MEGTAGADVA -- ${why}`)
          process.exit(3)
        }
        subject = replySubject(orig)
      }
      // The check reads the plain words the caller typed (--body), as the
      // outgoing gates do; the render mode names how they go out, so an
      // approval of a plain letter does not cover the signed HTML one, and a
      // threaded reply names its original so the approval binds to it too.
      const letter = {
        to: toList,
        cc: ccList,
        text: `${subject}\n${body}`,
        // PDB fork: a --signature hu|en letter keeps the render mode it has always
        // had in the envelope (the plain text is what the gates read and bind).
        render: has('html') ? '--html' : '',
        ...(replyToId ? { reply_to: ['graph', replyToId] } : {}),
        attachments: (attachments ?? []).map((a) => {
          const bytes = Buffer.from(a.contentBytes, 'base64')
          return { name: a.name, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
        }),
        raw_to: to,
        raw_cc: ccRaw ?? null,
        explicit_to: [to],
        explicit_cc: ccRaw ? [ccRaw] : [],
      }
      senderCheckOrExit(letter, true)
      // A working token before the approval is used;
      // sendMail reuses the token (APPROVALPRECHECK1122).
      await ensureToken()
      senderCheckOrExit(letter)
      // ATTACHDUPE925 (measured live 2026-09-25): the --attach file and the
      // signature's inline logo once shared one `attachments` key and the logo
      // silently replaced the file. They now travel in two separate fields
      // (attachments / inlineImages), so neither can shadow the other.
      await sendMail({
        attachments,
        to: toList,
        subject,
        body: signed ? signed.content : body,
        cc: ccList.length ? ccList : undefined,
        contentType: signed || has('html') ? 'HTML' : 'Text',
        inlineImages: signed?.inlineImages,
        replyToId,
      })
      console.log(replyToId ? `replied to ${replyToId} -> ${to}` : `sent to ${to}`)
      recordSent(letter)  // after the success line: a slow log write must not hide a delivered send
      break
    }
    default:
      console.error('usage: graph-mail.ts <verify|list|read|headers|send> [options] (see file header)')
      process.exit(2)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
