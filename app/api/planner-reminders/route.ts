// Due-date reminders in Microsoft Planner.
// BPS Pro keeps the record (document and dates). This route adds, updates, removes and checks
// the Planner task that reminds the assigned person, always as the signed-in user.
// Body: { action: 'assignees' | 'upsert' | 'remove' | 'status', ... }
import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '../../../lib/server-auth';
import {
  adminDb,
  readMicrosoftIdentity,
  saveMicrosoftIdentity,
  userMicrosoftToken,
} from '../../../lib/microsoft-tokens';
import {
  clearPlannerCache,
  createReminderTask,
  deleteReminderTask,
  findPlanByExactName,
  readReminderTask,
  updateReminderTask,
} from '../../../lib/planner';

export const runtime = 'nodejs';
export const maxDuration = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_STATUS = 60;

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });

// The Planner task id BPS Pro has saved for this block item, if any
async function savedTaskId(blockId: string, key: string): Promise<string | null> {
  const { data } = await adminDb().from('block_data').select('data').eq('block_id', blockId).maybeSingle();
  const id = (data as any)?.data?.plannerLinks?.[key]?.taskId;
  return typeof id === 'string' ? id : null;
}

export async function POST(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) return fail(401, 'Please log in again.');

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return fail(400, 'Bad request');
  }

  try {
    const auth = await userMicrosoftToken(user.id);

    // ---- who can be given a reminder ----
    if (body.action === 'assignees') {
      if (auth.connected) {
        const mine = await readMicrosoftIdentity(user.id);
        if (!mine.msUserId) await saveMicrosoftIdentity(user.id, auth.token);
      }
      const db = adminDb();
      const [{ data: links }, listed] = await Promise.all([
        db.from('microsoft_connections').select('user_id, ms_user_id'),
        db.auth.admin.listUsers({ page: 1, perPage: 200 }),
      ]);
      const ready = new Set((links ?? []).filter((l: any) => l.ms_user_id).map((l: any) => l.user_id));
      const people = (listed.data?.users ?? [])
        .map((u) => ({ userId: u.id, email: u.email ?? '', canAssign: ready.has(u.id) }))
        .filter((p) => p.email)
        .sort((a, b) => a.email.localeCompare(b.email));
      return NextResponse.json({ connected: auth.connected, people });
    }

    if (!auth.connected) {
      return fail(409, 'Connect Microsoft 365 first (Home page), then try again.');
    }
    const token = auth.token;

    // ---- add or update the reminder for one item ----
    if (body.action === 'upsert') {
      const block = body.block ?? {};
      const key = String(body.key ?? '');
      const title = String(body.title ?? '').trim().slice(0, 250);
      const dueDate = String(body.dueDate ?? '');
      const assigneeUserId = String(body.assigneeUserId ?? '');
      if (!UUID.test(String(block.id ?? '')) || !key || !title || !DATE.test(dueDate) || !UUID.test(assigneeUserId)) {
        return fail(400, 'Missing details for the Planner reminder.');
      }

      // The person the task is for must have connected Microsoft 365 in BPS Pro
      let who = await readMicrosoftIdentity(assigneeUserId);
      if (!who.msUserId && assigneeUserId === user.id) who = await saveMicrosoftIdentity(user.id, token);
      if (!who.msUserId) {
        return fail(409, 'That person has not connected Microsoft 365 in BPS Pro yet, so a task cannot be assigned to them.');
      }
      const { data: assignee } = await adminDb().auth.admin.getUserById(assigneeUserId);
      const assigneeEmail = assignee?.user?.email ?? who.msEmail ?? '';

      // Update the task BPS Pro added before, if it is still open
      const known = await savedTaskId(block.id, key);
      if (known && known === body.taskId) {
        const existing = await readReminderTask(known, token);
        if (typeof existing !== 'string' && !existing.done) {
          const updated = await updateReminderTask(existing, { title, dueDate, assigneeMsId: who.msUserId }, token);
          clearPlannerCache(user.id);
          clearPlannerCache(assigneeUserId);
          return NextResponse.json({ taskId: updated.id, planId: updated.planId, planTitle: '', assigneeEmail, created: false });
        }
      }

      // Otherwise add a new task in the plan named exactly like the block
      const names = [block.name, block.shortName].filter((n: unknown): n is string => typeof n === 'string');
      const plan = await findPlanByExactName(names, token);
      if (!plan) {
        return fail(404, `No Planner plan is named exactly "${names[0] ?? ''}", or you are not a member of it. Create or rename the plan in Planner, then save again.`);
      }
      const created = await createReminderTask({ planId: plan.id, title, dueDate, assigneeMsId: who.msUserId }, token);
      clearPlannerCache(user.id);
      clearPlannerCache(assigneeUserId);
      return NextResponse.json({ taskId: created.id, planId: plan.id, planTitle: plan.title, assigneeEmail, created: true });
    }

    // ---- remove the reminder for one item ----
    if (body.action === 'remove') {
      const blockId = String(body.blockId ?? '');
      const key = String(body.key ?? '');
      if (!UUID.test(blockId) || !key) return fail(400, 'Missing details for the Planner reminder.');
      const known = await savedTaskId(blockId, key);
      if (!known || known !== body.taskId) return NextResponse.json({ removed: false });
      const existing = await readReminderTask(known, token);
      // A completed task is kept in Planner as a record; only an open one is deleted
      if (typeof existing !== 'string' && !existing.done) {
        await deleteReminderTask(existing, token);
        clearPlannerCache(user.id);
        return NextResponse.json({ removed: true });
      }
      return NextResponse.json({ removed: false });
    }

    // ---- has each reminder been completed in Planner? ----
    if (body.action === 'status') {
      const ids: string[] = Array.isArray(body.taskIds)
        ? body.taskIds.filter((t: unknown): t is string => typeof t === 'string' && t.length > 0 && t.length < 200).slice(0, MAX_STATUS)
        : [];
      const tasks: Record<string, unknown> = {};
      for (let i = 0; i < ids.length; i += 10) {
        await Promise.all(
          ids.slice(i, i + 10).map(async (id) => {
            try {
              const t = await readReminderTask(id, token);
              tasks[id] =
                typeof t === 'string'
                  ? { state: t }
                  : { state: 'found', done: t.done, completedAt: t.completedAt, dueDate: t.dueDate };
            } catch {
              tasks[id] = { state: 'unknown' };
            }
          })
        );
      }
      return NextResponse.json({ tasks });
    }

    return fail(400, 'Unknown action');
  } catch (err) {
    console.error('Planner reminder failed:', err);
    const message = err instanceof Error ? err.message : 'Planner is unavailable';
    return fail(502, message);
  }
}
