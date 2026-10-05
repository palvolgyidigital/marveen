import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  listPendingTaskRetries, deletePendingTaskRetryById, listTaskRunHistory,
} from '../../db.js'
import { MAIN_AGENT_ID, STORE_DIR, currentBotName } from '../../config.js'
import { runAgent } from '../../agent.js'
import { logger } from '../../logger.js'
import { toPendingRetryView } from '../../pending-retries.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { isValidCronShape } from '../cron.js'
import { readBody, json, RequestBodyTooLargeError } from '../http-helpers.js'
import { sanitizeScheduleName, safeJoin } from '../sanitize.js'
import { listAgentNames } from '../agent-config.js'
import { readFileOr, readJsonObjectForWrite } from '../agent-config.js'
import {
  SCHEDULED_TASKS_DIR, MAX_SCHEDULED_TASK_PROMPT_LEN,
  listScheduledTasks, writeScheduledTask, markDefaultTaskRemoved, readScheduledTask,
  type ScheduledTaskWritten, type ScheduledTask,
} from '../scheduled-tasks-io.js'
import {
  registerScheduledTask, unregisterScheduledTask, verifyScheduledTask, describeVerdict,
} from '../schedule-registry.js'
import { runScheduledTaskNow, resolveTaskChannelTarget, isPairedChatId } from '../schedule-runner.js'
import type { RouteContext } from './types.js'
import { mayActAsOwner, refuseOwner } from './auth.js'
import { recordAction } from '../../action-log.js'

// OWNEREXEC1109: the fields that decide WHAT a scheduled task executes, WHERE its prompt is typed, and WHERE its output
// goes, rather than what it says or when it runs. A 'command' task is a shell command the runner starts with
// `bash -lc`, and a preCheck is a script it runs before every occurrence; both run inside the dashboard process,
// outside every tool hook. targetSession names the tmux pane the prompt is typed into (the runner also refuses one
// that is not a fleet session), and telegramChatId / channelProvider decide which chat receives the task's output.
// Setting or changing any of them is an owner action (mayActAsOwner: a session, or the shared token beside the
// owner's session cookie). The prompt, the agent, the cron, enabled, forceSend and skipIfBusy stay on today's path:
// the fleet edits those legitimately (a prompt to an agent is what the message queue already allows).
export const SCHEDULE_OWNER_FIELDS = [
  'type', 'command', 'timeoutMs', 'preCheck', 'preCheckTimeoutSeconds', 'targetSession', 'telegramChatId', 'channelProvider',
] as const

/** The owner fields this body sets to a value different from the stored task's. A field the body leaves out, or sends
 *  with the value it already has, is not a change, so re-saving a task unchanged needs no owner. null, '' and an
 *  absent value are the same. A type change counts only when 'command' is on either side (task and heartbeat both
 *  run the prompt). telegramChatId 'none' (no chat delivery) only narrows where output goes, so it is not counted.
 *  With no readable stored task every owner field the body names counts as a change (fail closed). */
export function changedScheduleOwnerFields(data: Record<string, unknown>, current: ScheduledTask | null): string[] {
  const norm = (v: unknown) => (v === null || v === '' ? undefined : v)
  const stored = (current ?? {}) as unknown as Record<string, unknown>
  return SCHEDULE_OWNER_FIELDS.filter((k) => {
    if (!Object.prototype.hasOwnProperty.call(data, k)) return false
    const next = norm(data[k])
    if (k === 'telegramChatId' && next === 'none') return false
    if (!current) return next !== undefined
    if (k === 'type') {
      const a = (next ?? 'task') as unknown
      const b = (norm(stored.type) ?? 'task') as unknown
      return a !== b && (a === 'command' || b === 'command')
    }
    return next !== norm(stored[k])
  })
}

// Resolve a URL-supplied schedule name to an on-disk dir, blocking path
// traversal. sanitizeScheduleName strips everything outside [a-z0-9-] (so no
// "." or "/" survives), the empty check rejects a name that sanitized away
// (which would otherwise resolve to the tasks root and delete/overwrite it),
// and safeJoin is a belt-and-suspenders guard against escaping the base.
// SCHEDCREATELOG930 (kártya 9930fecf, Pedro kérésére 2026-10-01): egy frissen
// létrehozott, közeli időpontra szóló egyszeri feladat kétszer NEM sült el
// (09-24), és a gyökér-ok kiderítéséhez a task_runs (24 órás ürülés) és a
// feladat-könyvtár (fire után eltűnik) semmilyen nyomot nem őriz meg a
// létrehozáskori configról. Ez a napló az, amin a KÖVETKEZŐ ilyen eset
// visszamérhető: minden sikeres POST egy sort ír, a teljes configgal, a
// kézbesítési feloldással (chatId / ambiguousCandidates) és a létrehozó
// ügynökkel. A sub-ágensek a self-pace hard-gate miatt sosem jutnak el idáig
// (self-pace-gate.mjs), tehát ha egyszer mégis pedrón kívüli név jelenik meg
// createdBy-ban, az önmagában lelet -- a kapu megkerülve.
//
// Fail-open: egy naplózási hiba SOHA nem buktathatja el a feladat
// létrehozását, csak egy warn-sort hagy a logger-ben (ugyanaz a minta, mint
// persistLastTickMs a schedule-runner.ts-ben).
export const SCHEDULE_CREATION_LOG_PATH = join(STORE_DIR, 'scheduled-task-creations.log')

export interface ScheduleCreationLogEntry {
  at: number
  name: string
  schedule: string
  type: string
  agent: string
  skipIfBusy: boolean
  telegramChatId: string | undefined
  createdBy: string | undefined
  resolvedChatId: string | null
  ambiguousCandidates: number | undefined
}

/** Pure: builds one JSON-line log entry. No filesystem, no clock -- `at` is
 *  passed in, so this is tested without touching Date.now() or disk. */
export function formatScheduleCreationLogLine(entry: ScheduleCreationLogEntry): string {
  const row = {
    ts: new Date(entry.at).toISOString(),
    name: entry.name,
    schedule: entry.schedule,
    type: entry.type,
    agent: entry.agent,
    skipIfBusy: entry.skipIfBusy,
    telegramChatId: entry.telegramChatId ?? null,
    createdBy: entry.createdBy ?? 'unknown',
    resolvedChatId: entry.resolvedChatId,
    ambiguousCandidates: entry.ambiguousCandidates ?? null,
  }
  return `${JSON.stringify(row)}\n`
}

function appendScheduleCreationLog(entry: ScheduleCreationLogEntry): void {
  try {
    appendFileSync(SCHEDULE_CREATION_LOG_PATH, formatScheduleCreationLogLine(entry))
  } catch (err) {
    logger.warn({ err, name: entry.name }, 'schedule-creation-log: failed to append (task was still created)')
  }
}

function resolveScheduleDir(rawName: string): { name: string; dir: string } | null {
  let decoded: string
  try { decoded = decodeURIComponent(rawName) } catch { return null }
  const name = sanitizeScheduleName(decoded)
  if (!name) return null
  try {
    return { name, dir: safeJoin(SCHEDULED_TASKS_DIR, name) }
  } catch { return null }
}

// HBSCHEDSZAM903: the hourly heartbeat digest's "enabled schedules" figure was
// the ONE number the agent computed itself (counting enabled:true in the raw
// /api/schedules array), and it drifted to a 13x error (376 reported vs 29
// real). Serve the counts pre-computed so the digest copies a number instead
// of deriving one. Pure and exported so the counting rule is unit-testable.
export function summarizeScheduledTasks(tasks: Array<{ enabled?: boolean }>): { total: number; enabled: number; disabled: number } {
  // The same rule the toggle route uses: a task is enabled unless enabled is
  // explicitly false (absent field = enabled).
  const enabled = tasks.filter(t => t.enabled !== false).length
  return { total: tasks.length, enabled, disabled: tasks.length - enabled }
}

// Scheduled-task registry: an in-place edit (PUT / toggle) rewrites the
// task starting from its CURRENT files and then registers the result. If those
// files were changed outside the API, re-registering would launder the foreign
// content (a toggle carries no prompt, a PUT rarely carries every config field),
// so the edit is refused until the operator reviews and re-registers the task
// (schedule-registry-cli) or deletes and re-creates it.
function foreignTaskBody(name: string): Record<string, unknown> | null {
  const current = readScheduledTask(name)
  if (!current) return null
  const v = verifyScheduledTask(current)
  if (v.ok) return null
  return {
    error: `Schedule files changed outside the dashboard API: ${describeVerdict(v)}. ` +
      `Review the files, then re-register (node dist/web/schedule-registry-cli.js register ${name}) or delete and re-create the task.`,
    registry: v.reason,
  }
}

function refuseIfForeign(res: RouteContext['res'], name: string): boolean {
  const body = foreignTaskBody(name)
  if (!body) return false
  json(res, body, 409)
  return true
}

// Record the just-written files as trusted: the bytes the route WROTE, not
// whatever is on disk a moment later (a concurrent writer in between makes the
// hashes differ and nothing is registered). A failure leaves a task on disk
// the runner will refuse (fail-closed), so the caller must hear about it.
// A create writes only SKILL.md and task-config.json into a dir that did not
// exist, so it also refuses any other file found there (noUnwrittenDirFiles).
const NOT_REGISTERED = { error: 'Schedule written but NOT registered; the runner will not fire it until it is re-saved or re-registered' }
function registerWritten(name: string, source: string, written: ScheduledTaskWritten | undefined, opts: { noUnwrittenDirFiles?: boolean; preCheckSha256?: string } = {}): boolean {
  try {
    if (registerScheduledTask(name, source, written, opts)) return true
  } catch (err) {
    // The approved-bytes refusal is the schedule_change consumer's to report (refused, not failed).
    if ((err as { code?: unknown }).code === 'precheck_script_changed') throw err
    logger.error({ err, name }, 'schedule-registry: registration after API write failed')
  }
  return false
}

function registerAfterWrite(
  res: RouteContext['res'], name: string, source: string, written: ScheduledTaskWritten | undefined,
  opts: { noUnwrittenDirFiles?: boolean } = {},
): boolean {
  if (registerWritten(name, source, written, opts)) return true
  json(res, NOT_REGISTERED, 500)
  return false
}

export type ScheduleUpdate = Parameters<typeof writeScheduledTask>[1]

/** The PUT's value checks of an update body (the schedule_change proposal runs them too); null when it passes. */
export function scheduleUpdateProblem(data: ScheduleUpdate): { status: number; error: string } | null {
  if (data.once !== undefined && typeof data.once !== 'boolean') return { status: 400, error: 'once must be true or false' }
  // The body goes to writeScheduledTask whole, so a preCheck of any JSON
  // type used to be stored as is. The runner and the registry hash treat a
  // non-string as no script (#2100), so storing one only leaves a config
  // that says something the runner ignores. null stays allowed: it clears it.
  if (data.preCheck != null && typeof data.preCheck !== 'string') return { status: 400, error: 'preCheck must be a string (a script path) or null' }
  if (data.prompt !== undefined && data.prompt.length > MAX_SCHEDULED_TASK_PROMPT_LEN) {
    return { status: 413, error: `Prompt too large (${data.prompt.length} chars, max ${MAX_SCHEDULED_TASK_PROMPT_LEN})` }
  }
  if (data.schedule !== undefined && !isValidCronShape(data.schedule)) return { status: 400, error: 'Invalid cron expression' }
  return null
}

/** The PUT's write of an existing task, after its owner gate and value checks: refused on foreign files (409), else
 *  written and registered (500 when the registration failed). The schedule_change consumer applies through it too. */
export function applyScheduleUpdate(name: string, data: ScheduleUpdate, source: string, opts: { preCheckSha256?: string; actor?: string | null } = {}): { status: number; body: Record<string, unknown> } {
  const foreign = foreignTaskBody(name)
  if (foreign) return { status: 409, body: foreign }
  const written = writeScheduledTask(name, data)
  if (!registerWritten(name, source, written, opts)) return { status: 500, body: NOT_REGISTERED }
  recordAction('schedule', `update ${name} (${source}): ${Object.keys(data).sort().join(', ')}`, { schedule: name, action: 'update' }, opts.actor ?? null)
  return { status: 200, body: { ok: true } }
}

/** Who made a route's change, for the action log: the self-asserted agent id, else the user, else the auth kind. */
function actorOf(ctx: RouteContext): string | null {
  return ctx.auth?.agent ?? ctx.auth?.user ?? ctx.auth?.kind ?? null
}

function recordScheduleAction(ctx: RouteContext, action: string, name: string, detail = ''): void {
  recordAction('schedule', `${action} ${name}${detail ? `: ${detail}` : ''}`, { schedule: name, action }, actorOf(ctx))
}

// The list form of a task: everything but the prompt, which is replaced by its length and
// sha256 (card 12b0f698).
export function withoutPrompt(task: ScheduledTask): Omit<ScheduledTask, 'prompt'> & { promptLength: number; promptSha256: string } {
  const { prompt, ...rest } = task
  return { ...rest, promptLength: prompt.length, promptSha256: createHash('sha256').update(prompt).digest('hex') }
}

export async function tryHandleSchedules(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/schedules/agents' && method === 'GET') {
    const agentNames = listAgentNames()
    const agents = [
      { name: MAIN_AGENT_ID, label: currentBotName(), avatar: '/api/marveen/avatar' },
      ...agentNames.map(n => ({ name: n, label: n, avatar: `/api/agents/${encodeURIComponent(n)}/avatar` }))
    ]
    json(res, agents)
    return true
  }

  if (path === '/api/schedules/expand-questions' && method === 'POST') {
    const body = await readBody(req)
    const { prompt, agent } = JSON.parse(body.toString()) as { prompt: string; agent?: string }
    if (!prompt?.trim()) { json(res, { error: 'Prompt is required' }, 400); return true }

    const aiPrompt = `A felhasznalo egy utemezett feladatot akar letrehozni egy AI agensnek. A rovid leirasa:
"${prompt.trim()}"
${agent ? `Az agens neve: ${agent}` : ''}

Generalj 3-4 feleletvalasztos kerdest, amivel pontositani lehet a feladatot. Minden kerdeshez adj 2-4 valaszlehetoseget.

Valaszolj KIZAROLAG JSON formatumban, semmi mas:
[
  {"question": "Kerdes szovege?", "options": ["Opcio 1", "Opcio 2", "Opcio 3"]},
  {"question": "Masik kerdes?", "options": ["A", "B"]}
]`

    try {
      const { text } = await runAgent(aiPrompt)
      if (!text) throw new Error('No response')
      const jsonMatch = text.match(/\[[\s\S]*\]/)
      if (!jsonMatch) throw new Error('Invalid response format')
      const questions = JSON.parse(jsonMatch[0])
      json(res, questions)
    } catch (err) {
      logger.error({ err }, 'Failed to generate expand questions')
      json(res, { error: 'Failed to generate questions' }, 500)
    }
    return true
  }

  if (path === '/api/schedules/expand-prompt' && method === 'POST') {
    const body = await readBody(req)
    const { prompt, answers } = JSON.parse(body.toString()) as { prompt: string; answers: { question: string; answer: string }[] }
    if (!prompt?.trim()) { json(res, { error: 'Prompt is required' }, 400); return true }

    const answersText = answers.map((a: { question: string; answer: string }) => `Kerdes: ${a.question}\nValasz: ${a.answer}`).join('\n\n')

    const aiPrompt = `Bovitsd ki ezt a rovid feladat-leirast egy reszletes, egyertelmu promptta amit egy AI asszisztens vegre tud hajtani.
A prompt legyen magyar nyelvu, konkret utasitasokkal.

Rovid leiras: "${prompt.trim()}"

A felhasznalo valaszai a pontosito kerdesekre:
${answersText}

Az eredmeny CSAK a kibovitett prompt szovege legyen, semmi mas. Ne hasznalj code fence-t.`

    try {
      const { text } = await runAgent(aiPrompt)
      if (!text) throw new Error('No response')
      let expanded = text.trim()
      if (expanded.startsWith('```')) expanded = expanded.replace(/^```\w*\n?/, '').replace(/\n?```$/, '')
      json(res, { prompt: expanded })
    } catch (err) {
      logger.error({ err }, 'Failed to expand prompt')
      json(res, { error: 'Failed to expand prompt' }, 500)
    }
    return true
  }

  // Card 12b0f698: the list leaves the prompts out unless asked (?include=prompt). About
  // 2338 tasks travel on every read, and most readers want a name, a cron or a flag; the
  // prompt's length and sha256 stay, so a changed prompt is still visible. The dashboard's
  // schedule editor asks for the prompts (web/app.js loadSchedules).
  if (path === '/api/schedules' && method === 'GET') {
    const include = ctx.url.searchParams.get('include')
    if (include !== null && include !== 'prompt') {
      json(res, { error: 'unknown include', include, accepted: ['prompt'] }, 400)
      return true
    }
    // `registry`: 'ok' when the runner would fire the task, else the reason it
    // will not ('unregistered', 'hash-mismatch', 'no-hash', 'registry-error'),
    // so an operator sees a skipped task without reading the log. Verified on
    // the full task, before the list form drops the prompt.
    json(res, listScheduledTasks().map(t => {
      const v = verifyScheduledTask(t)
      const registry = v.ok ? 'ok' : v.reason
      return include === 'prompt' ? { ...t, registry } : { ...withoutPrompt(t), registry }
    }))
    return true
  }

  if (path === '/api/schedules/summary' && method === 'GET') {
    json(res, summarizeScheduledTasks(listScheduledTasks()))
    return true
  }

  if (path === '/api/schedules' && method === 'POST') {
    let body: Buffer
    try {
      body = await readBody(req, { maxBytes: 256 * 1024 })
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        json(res, { error: `Request body too large (max ${err.limit} bytes)` }, 413)
        return true
      }
      throw err
    }
    const data = JSON.parse(body.toString()) as {
      name: string; description: string; prompt: string; schedule: string; agent?: string; type?: string; skipIfBusy?: boolean; forceSend?: boolean; targetSession?: string; once?: boolean; telegramChatId?: string; createdBy?: string
    }
    const name = sanitizeScheduleName(data.name || '')
    if (!name) { json(res, { error: 'Name is required' }, 400); return true }
    if (!data.prompt?.trim()) { json(res, { error: 'Prompt is required' }, 400); return true }
    if (data.prompt.length > MAX_SCHEDULED_TASK_PROMPT_LEN) {
      json(res, {
        error: `Prompt too large (${data.prompt.length} chars, max ${MAX_SCHEDULED_TASK_PROMPT_LEN})`,
      }, 413)
      return true
    }
    if (!data.schedule?.trim()) { json(res, { error: 'Schedule is required' }, 400); return true }
    if (!isValidCronShape(data.schedule)) { json(res, { error: 'Invalid cron expression' }, 400); return true }
    if (data.once !== undefined && typeof data.once !== 'boolean') { json(res, { error: 'once must be true or false' }, 400); return true }
    // The create below writes only type and targetSession of the owner fields; any other one with a value used to be
    // dropped behind a 200. Refuse it by name, so the caller sets it after creation instead of believing it is set.
    // telegramChatId 'none' is no delivery instruction, not a value: skipped here as in changedScheduleOwnerFields.
    // PDB fork (Marci 2026-12-07, option C): this POST writes telegramChatId (BOBGATE902 below), so a chat id is not an
    // unwritten field when the create may set it: from an owner session, or when the id is already one of the TARGET
    // agent's paired senders (allowFrom of the same access.json the delivery fallback reads -- no new reach, the
    // fallback could deliver there anyway). Any other chat id keeps upstream's 400.
    const chatIdOk = (v: unknown) => typeof v === 'string' && v.trim() !== '' &&
      (mayActAsOwner(ctx.auth, req) || isPairedChatId(data.agent || MAIN_AGENT_ID, v))
    const unwritten = SCHEDULE_OWNER_FIELDS.filter((k) => {
      const v = (data as Record<string, unknown>)[k]
      if (k === 'telegramChatId' && chatIdOk(v)) return false
      return k !== 'type' && k !== 'targetSession' && v != null && v !== '' && !(k === 'telegramChatId' && v === 'none')
    })
    if (unwritten.length > 0) {
      json(res, {
        error: `Creating a task does not set ${unwritten.join(', ')}. Create it without, then set it with PUT /api/schedules/${name} (an owner session).`,
        fields: unwritten,
      }, 400)
      return true
    }
    // OWNEREXEC1109: a 'command' task is a shell command, created only by the owner (see SCHEDULE_OWNER_FIELDS).
    if (data.type === 'command' && !mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Creating a command task needs the dashboard login (an owner session).')
      return true
    }
    if (data.targetSession && !mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, "A task typed into another session than its agent's needs the dashboard login (an owner session).")
      return true
    }

    const dir = join(SCHEDULED_TASKS_DIR, name)
    if (existsSync(dir)) { json(res, { error: 'Schedule already exists' }, 409); return true }

    // BOBGATE902: telegramChatId used to be silently dropped here -- the type
    // cast above didn't list it and this object literal didn't copy it, so a
    // POST that targeted e.g. David's chat_id landed with NO telegramChatId
    // on disk. resolveBoundChannel then fell back to the creating agent's own
    // owner chat, so the message went to the WRONG recipient with no error at
    // all -- the same failure class as the 2026-08-31 misaddressed-reply
    // incident, just produced by the API instead of by a hand-typed reply.
    // writeScheduledTask (scheduled-tasks-io.ts) already normalizes/accepts
    // the field and PUT already passed it through untouched; only this POST
    // object literal needed the field added.
    const agentName = data.agent || MAIN_AGENT_ID
    const telegramChatId = data.telegramChatId?.trim() || undefined
    const written = writeScheduledTask(name, {
      description: data.description || '',
      prompt: data.prompt.trim(),
      schedule: data.schedule.trim(),
      agent: agentName,
      enabled: true,
      type: data.type || 'task',
      skipIfBusy: data.skipIfBusy === true,
      forceSend: data.forceSend === true,
      targetSession: data.targetSession || undefined,
      once: data.once,
      telegramChatId,
    })
    if (!registerAfterWrite(res, name, 'api:create', written, { noUnwrittenDirFiles: true })) return true
    logger.info({ name, schedule: data.schedule, once: data.once === true }, 'Scheduled task created')
    recordScheduleAction(ctx, 'create', name, `cron ${data.schedule.trim()}, agent ${data.agent || MAIN_AGENT_ID}`)
    // Report the ACTUALLY RESOLVED delivery target, not just ok:true -- so a
    // caller can catch a misconfiguration (wrong/missing chat_id, ambiguous
    // sub-agent DM set) from the response itself, without re-reading the
    // task-config.json file as the only way to verify (Pedro's request,
    // msg 2611, 2026-09-02). resolveTaskChannelTarget is the runner's own
    // precedence, so the answer is the target the task will really use.
    const delivery = resolveTaskChannelTarget({ agent: agentName, telegramChatId })
    appendScheduleCreationLog({
      at: Date.now(),
      name,
      schedule: data.schedule.trim(),
      type: data.type || 'task',
      agent: agentName,
      skipIfBusy: data.skipIfBusy === true,
      telegramChatId,
      createdBy: data.createdBy,
      resolvedChatId: delivery.chatId,
      ambiguousCandidates: delivery.ambiguousCandidates,
    })
    json(res, { ok: true, name, delivery })
    return true
  }

  const scheduleUpdateMatch = path.match(/^\/api\/schedules\/([^/]+)$/)
  if (scheduleUpdateMatch && method === 'PUT') {
    const resolved = resolveScheduleDir(scheduleUpdateMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }

    let body: Buffer
    try {
      body = await readBody(req, { maxBytes: 256 * 1024 })
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        json(res, { error: `Request body too large (max ${err.limit} bytes)` }, 413)
        return true
      }
      throw err
    }
    const data = JSON.parse(body.toString()) as {
      description?: string; prompt?: string; schedule?: string; agent?: string; enabled?: boolean; type?: string; skipIfBusy?: boolean; forceSend?: boolean; targetSession?: string; once?: boolean; preCheck?: string
    }
    // OWNEREXEC1109: before any validation or write. Only a real change of an owner field needs the owner.
    const execChanges = changedScheduleOwnerFields(data as Record<string, unknown>, readScheduledTask(name))
    if (execChanges.length > 0 && !mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, `Changing ${execChanges.join(', ')} of a scheduled task needs the dashboard login (an owner session).`, { fields: execChanges })
      return true
    }
    const problem = scheduleUpdateProblem(data)
    if (problem) { json(res, { error: problem.error }, problem.status); return true }
    const applied = applyScheduleUpdate(name, data, 'api:update', { actor: actorOf(ctx) })
    if (applied.status !== 200) { json(res, applied.body, applied.status); return true }
    logger.info({ name }, 'Scheduled task updated')
    json(res, { ok: true })
    return true
  }

  if (scheduleUpdateMatch && method === 'DELETE') {
    const resolved = resolveScheduleDir(scheduleUpdateMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    // Scheduled-task registry: a deleted task leaves no trust behind -- a later plant with
    // the same name and bytes must not inherit the old registration. Unregister
    // FIRST and fail the request if that fails: answering 200 with the files gone
    // would leave a live registry entry behind a "deleted" task, and a re-plant of
    // the same bytes would fire. Nothing is deleted then; the caller can retry.
    try { unregisterScheduledTask(name) } catch (err) {
      logger.error({ err, name }, 'schedule-registry: unregister on delete failed; task NOT deleted')
      json(res, { error: 'Schedule NOT deleted: its registry entry could not be removed (retry, or check the dashboard DB)' }, 500)
      return true
    }
    rmSync(dir, { recursive: true, force: true })
    // #796: remember the removal so a shipped default is not re-seeded on the
    // next restart/update. Harmless for a user-authored task (the seeders only
    // ever revisit shipped names); a later re-create with this name clears it.
    markDefaultTaskRemoved(name)
    logger.info({ name }, 'Scheduled task deleted')
    recordScheduleAction(ctx, 'delete', name)
    json(res, { ok: true })
    return true
  }

  const scheduleToggleMatch = path.match(/^\/api\/schedules\/([^/]+)\/toggle$/)
  if (scheduleToggleMatch && method === 'POST') {
    const resolved = resolveScheduleDir(scheduleToggleMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }

    if (refuseIfForeign(res, name)) return true
    const configPath = join(dir, 'task-config.json')
    let config: Record<string, unknown> = {}
    // JSONCLOBBER926: a corrupt task-config.json is refused, not reset to {enabled}.
    config = readJsonObjectForWrite(configPath)
    const newEnabled = !(config.enabled !== false)
    config.enabled = newEnabled
    // The toggle writes only the config; the SKILL.md it registers along with
    // it is the one read here, right after the trust check above.
    let skillBytes: Buffer | null = null
    try { skillBytes = readFileSync(join(dir, 'SKILL.md')) } catch { /* command task: no SKILL.md */ }
    const configContent = JSON.stringify(config, null, 2)
    atomicWriteFileSync(configPath, configContent)
    if (!registerAfterWrite(res, name, 'api:toggle', { skill: skillBytes, config: configContent })) return true
    logger.info({ name, enabled: newEnabled }, 'Scheduled task toggled')
    recordScheduleAction(ctx, newEnabled ? 'enable' : 'disable', name)
    json(res, { ok: true, enabled: newEnabled })
    return true
  }

  const scheduleRunMatch = path.match(/^\/api\/schedules\/([^/]+)\/run$/)
  if (scheduleRunMatch && method === 'POST') {
    const resolved = resolveScheduleDir(scheduleRunMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    const result = await runScheduledTaskNow(name)
    if (!result.ok) { json(res, { error: result.error }, 400); return true }
    // Caller identity for the audit trail: the endpoint accepts any valid
    // dashboard bearer token (shared across every agent, no per-agent
    // scoping), so ctx.auth alone never distinguishes who fired this. Remote
    // address + User-Agent are the only signal available post-hoc when the
    // question "who ran this" comes up later and the requester is unknown
    // (measured 2026-09-01: unanswerable from the log as it stood before).
    logger.info({
      name,
      result: result.result,
      remote: req.socket?.remoteAddress ?? 'unknown',
      xff: req.headers['x-forwarded-for'] ?? '',
      userAgent: req.headers['user-agent'] ?? '',
    }, 'Scheduled task run-now fired')
    json(res, { ok: true, result: result.result })
    return true
  }

  if (path === '/api/schedules/pending' && method === 'GET') {
    const now = Date.now()
    const rows = listPendingTaskRetries().map(r => toPendingRetryView(r, now))
    json(res, rows)
    return true
  }

  const scheduleRunsMatch = path.match(/^\/api\/schedules\/([^/]+)\/runs$/)
  if (scheduleRunsMatch && method === 'GET') {
    const resolved = resolveScheduleDir(scheduleRunsMatch[1])
    if (!resolved) { json(res, { error: 'Schedule not found' }, 404); return true }
    const { name, dir } = resolved
    if (!existsSync(dir)) { json(res, { error: 'Schedule not found' }, 404); return true }
    const runs = listTaskRunHistory(name, 10)
    json(res, runs)
    return true
  }

  const pendingCancelMatch = path.match(/^\/api\/schedules\/pending\/(\d+)$/)
  if (pendingCancelMatch && method === 'DELETE') {
    const id = parseInt(pendingCancelMatch[1], 10)
    if (!Number.isFinite(id)) { json(res, { error: 'Invalid id' }, 400); return true }
    const removed = deletePendingTaskRetryById(id)
    if (!removed) { json(res, { error: 'Pending retry not found' }, 404); return true }
    logger.info({ id }, 'Pending scheduled-task retry cancelled via API')
    json(res, { ok: true })
    return true
  }

  return false
}
