// R3-16 (#11, D8, C7): HTTP routes for Person Context Cards (Layer B) and
// Manual Topic Context Cards (Layer C):
//   GET    /api/v1/context-cards/people
//   POST   /api/v1/context-cards/people
//   DELETE /api/v1/context-cards/people/:id
//   GET    /api/v1/context-cards/topics
//   POST   /api/v1/context-cards/topics
//   DELETE /api/v1/context-cards/topics/:id
import type { Context, Hono } from 'hono';
import { ContextCardPiiBlockedError, ContextCardValidationError } from './cards.js';
import type { RollingContextService } from './rollingContext.js';

export interface RollingContextRouteDeps {
  rollingContext?: Pick<
    RollingContextService,
    'listPeople' | 'savePerson' | 'deletePerson' | 'listTopics' | 'saveTopic' | 'deleteTopic'
  >;
  tenantId?: string;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'This part of NamBox is not built yet' }, 501);
}

class InvalidJsonBodyError extends Error {
  readonly status = 400 as const;
  readonly code = 'invalid_json' as const;
  constructor() {
    super('Request body must be valid JSON');
    this.name = 'InvalidJsonBodyError';
  }
}

async function parseJsonObject(c: Context): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new InvalidJsonBodyError();
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContextCardValidationError('invalid_params', 'Request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

function handleCardError(c: Context, err: unknown) {
  if (err instanceof InvalidJsonBodyError) {
    return c.json({ code: err.code, message: err.message }, 400);
  }
  if (err instanceof ContextCardPiiBlockedError) {
    return c.json({ code: err.code, message: err.message, hits: err.hits }, 422);
  }
  if (err instanceof ContextCardValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  throw err;
}

export function mountRollingContextRoutes(api: Hono, deps: RollingContextRouteDeps): void {
  const actor = deps.tenantId
    ? { id: deps.tenantId, kind: 'owner' as const }
    : { id: null, kind: 'system' as const };

  // --- Layer B: Person Context Cards ---

  api.get('/context-cards/people', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const people = await deps.rollingContext.listPeople();
    return c.json({ people });
  });

  api.post('/context-cards/people', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    try {
      const body = await parseJsonObject(c);
      const saved = await deps.rollingContext.savePerson({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        display_label: typeof body.display_label === 'string' ? body.display_label : '',
        email_addresses: Array.isArray(body.email_addresses)
          ? body.email_addresses.filter((x): x is string => typeof x === 'string')
          : [],
        ...(typeof body.role === 'string' ? { role: body.role } : {}),
        ...(Array.isArray(body.projects)
          ? { projects: body.projects.filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(typeof body.reply_tone === 'string' ? { reply_tone: body.reply_tone } : {}),
        ...(body.is_patient === true ? { is_patient: true } : {}),
        ...(typeof body.sensitivity === 'string' ? { sensitivity: body.sensitivity } : {}),
        actor,
      });
      return c.json(saved, body.id ? 200 : 201);
    } catch (err) {
      return handleCardError(c, err);
    }
  });

  api.delete('/context-cards/people/:id', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const id = c.req.param('id');
    const deleted = await deps.rollingContext.deletePerson(id, actor);
    if (!deleted) {
      return c.json({ code: 'not_found', message: 'Person context card not found' }, 404);
    }
    return c.json({ ok: true, id });
  });

  // --- Layer C: Manual Topic Context Cards ---

  api.get('/context-cards/topics', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const includeArchived = c.req.query('include_archived') === 'true';
    const topics = await deps.rollingContext.listTopics({ includeArchived });
    return c.json({ topics });
  });

  api.post('/context-cards/topics', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    try {
      const body = await parseJsonObject(c);
      const saved = await deps.rollingContext.saveTopic({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        title: typeof body.title === 'string' ? body.title : '',
        summary: typeof body.summary === 'string' ? body.summary : '',
        ...(Array.isArray(body.keywords)
          ? { keywords: body.keywords.filter((x): x is string => typeof x === 'string') }
          : {}),
        actor,
      });
      return c.json(saved, body.id ? 200 : 201);
    } catch (err) {
      return handleCardError(c, err);
    }
  });

  api.delete('/context-cards/topics/:id', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const id = c.req.param('id');
    const deleted = await deps.rollingContext.deleteTopic(id, actor);
    if (!deleted) {
      return c.json({ code: 'not_found', message: 'Topic context card not found' }, 404);
    }
    return c.json({ ok: true, id });
  });
}

export interface DepartmentContextRouteDeps {
  departmentContext?: Pick<
    import('./departmentOverlays.js').DepartmentContextService,
    | 'listDepartmentOverlays'
    | 'getDepartmentOverlay'
    | 'saveDepartmentOverlay'
    | 'deleteDepartmentOverlay'
    | 'resolveEffectiveContext'
    | 'proposeContextDiff'
    | 'listContextDiffProposals'
    | 'applyApprovedContextDiff'
  >;
  tenantId?: string;
  onChanged?: (recordId?: string) => void;
}

export function mountDepartmentContextRoutes(api: Hono, deps: DepartmentContextRouteDeps): void {
  const ownerActor = deps.tenantId
    ? { id: deps.tenantId, kind: 'owner' as const }
    : { id: null, kind: 'system' as const };

  const handleDeptError = async (c: Context, err: unknown) => {
    const { ContextDiffStateError, DepartmentContextPhiBlockedError } = await import('./departmentOverlays.js');
    const { ApiError } = await import('../../../web/src/api/errors.js');
    if (err instanceof DepartmentContextPhiBlockedError) {
      return c.json({ code: err.code, message: err.message }, err.status);
    }
    if (err instanceof ContextDiffStateError) {
      return c.json({ code: err.code, message: err.message }, err.status);
    }
    if (err instanceof ApiError) {
      return c.json({ code: err.code, message: err.message }, err.status as 400 | 404 | 409 | 422 | 423);
    }
    return handleCardError(c, err);
  };

  // --- Department Context Overlays ---

  api.get('/context/departments', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const workspace = c.req.query('workspace');
      const overlays = await deps.departmentContext.listDepartmentOverlays(workspace);
      return c.json({ overlays });
    } catch (err) {
      return handleDeptError(c, err);
    }
  });

  api.get('/context/departments/:workspace/:department', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const overlay = await deps.departmentContext.getDepartmentOverlay(
        c.req.param('workspace'),
        c.req.param('department'),
      );
      if (!overlay) {
        return c.json({ code: 'not_found', message: 'Department context overlay not found' }, 404);
      }
      return c.json(overlay);
    } catch (err) {
      return handleDeptError(c, err);
    }
  });

  const handleSaveOverlay = async (c: Context, pathWorkspace?: string, pathDepartment?: string) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const body = await parseJsonObject(c);
      const workspace_key = pathWorkspace ?? (typeof body.workspace_key === 'string' ? body.workspace_key : '');
      const department_key = pathDepartment ?? (typeof body.department_key === 'string' ? body.department_key : '');
      const saved = await deps.departmentContext.saveDepartmentOverlay({
        workspace_key,
        department_key,
        title: typeof body.title === 'string' ? body.title : '',
        summary: typeof body.summary === 'string' ? body.summary : '',
        pinned_facts: Array.isArray(body.pinned_facts)
          ? body.pinned_facts.filter((x): x is string => typeof x === 'string')
          : [],
        ...(Array.isArray(body.source_record_ids)
          ? { source_record_ids: body.source_record_ids.filter((x): x is string => typeof x === 'string') }
          : {}),
        actor: ownerActor,
      });
      deps.onChanged?.(saved.id);
      return c.json(saved, 200);
    } catch (err) {
      return handleDeptError(c, err);
    }
  };

  api.put('/context/departments', (c) => handleSaveOverlay(c));
  api.put('/context/departments/:workspace/:department', (c) =>
    handleSaveOverlay(c, c.req.param('workspace'), c.req.param('department')));

  api.delete('/context/departments/:workspace/:department', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const workspace_key = c.req.param('workspace');
      const department_key = c.req.param('department');
      const deleted = await deps.departmentContext.deleteDepartmentOverlay(
        workspace_key,
        department_key,
        ownerActor,
      );
      if (!deleted) {
        return c.json({ code: 'not_found', message: 'Department context overlay not found' }, 404);
      }
      deps.onChanged?.();
      return c.json({ ok: true, workspace_key, department_key });
    } catch (err) {
      return handleDeptError(c, err);
    }
  });

  api.get('/context/effective', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const workspace = c.req.query('workspace') ?? '';
      const department = c.req.query('department');
      const effective = await deps.departmentContext.resolveEffectiveContext(workspace, department);
      return c.json(effective);
    } catch (err) {
      return handleDeptError(c, err);
    }
  });

  // --- Proposal-Gated "Update Context?" Diffs ---

  api.get('/context/diffs', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const include = c.req.query('include') === 'all' ? 'all' : 'waiting';
      const diffs = await deps.departmentContext.listContextDiffProposals(include);
      return c.json({ diffs });
    } catch (err) {
      return handleDeptError(c, err);
    }
  });

  api.post('/context/diffs/propose', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const body = await parseJsonObject(c);
      const targetKind = body.target_kind === 'department'
        ? 'department'
        : body.target_kind === 'workspace'
          ? 'workspace'
          : ('' as 'workspace' | 'department');
      const proposed = await deps.departmentContext.proposeContextDiff({
        target_kind: targetKind,
        workspace_key: typeof body.workspace_key === 'string' ? body.workspace_key : '',
        ...(typeof body.department_key === 'string' ? { department_key: body.department_key } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        after_text: typeof body.after_text === 'string' ? body.after_text : '',
        ...(Array.isArray(body.pinned_facts)
          ? { pinned_facts: body.pinned_facts.filter((x): x is string => typeof x === 'string') }
          : {}),
        rationale: typeof body.rationale === 'string' ? body.rationale : '',
        ...(Array.isArray(body.source_record_ids)
          ? { source_record_ids: body.source_record_ids.filter((x): x is string => typeof x === 'string') }
          : {}),
        origin: body.origin === 'rule' || body.origin === 'owner' ? body.origin : 'agent',
        actor: ownerActor,
      });
      deps.onChanged?.();
      return c.json(proposed, 201);
    } catch (err) {
      return handleDeptError(c, err);
    }
  });

  api.post('/context/diffs/:proposalId/apply', async (c) => {
    if (!deps.departmentContext) return notBuilt(c);
    try {
      const proposalId = c.req.param('proposalId');
      let shownActionHash: string | undefined;
      const contentType = c.req.header('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const body = await parseJsonObject(c);
        if (typeof body.shown_action_hash === 'string' && body.shown_action_hash.trim()) {
          shownActionHash = body.shown_action_hash.trim();
        }
      }
      const applied = await deps.departmentContext.applyApprovedContextDiff({
        proposal_id: proposalId,
        ...(shownActionHash ? { shown_action_hash: shownActionHash } : {}),
        actor: ownerActor,
      });
      deps.onChanged?.(applied.record_id);
      return c.json(applied, 200);
    } catch (err) {
      return handleDeptError(c, err);
    }
  });
}
