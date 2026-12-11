/**
 * Persistence of container runtime state (managed flag, CLI status, virtual key).
 */
import { db, nowIso } from '../db.ts';
import { OVERRIDE_TOOLS } from '../cli/model-choice.ts';
import type { AnmContainer, CliStatus, ContainerStatus } from '../domain/types.ts';

interface Row {
  id: string;
  name: string;
  image: string;
  node_id: string;
  managed: number;
  cli_tool: string | null;
  cli_status: string;
  virtual_key: string | null;
  gateway_configured: number;
  matched_by: string | null;
  last_probe_at: string | null;
  model_overrides: string | null;
  created_at: string;
}

/** Deserialize per-container model overrides: treat bad data as empty so one dirty JSON cannot block the whole list */
function parseOverrides(raw: string | null): AnmContainer['modelOverrides'] {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out: AnmContainer['modelOverrides'] = {};
    // Derived from the same list the writers use; a hardcoded subset here silently drops newer tools
    // (dsh-tui's selection saved fine but never came back, so the UI showed "follow provider default")
    for (const k of OVERRIDE_TOOLS) {
      if (typeof obj[k] === 'string' && obj[k].trim()) out[k] = obj[k].trim();
    }
    return out;
  } catch {
    return {};
  }
}

function toDomain(r: Row): AnmContainer {
  return {
    id: r.id,
    name: r.name,
    image: r.image,
    nodeId: r.node_id,
    nodeKind: r.node_id === 'local-windows' ? 'windows-local' : 'docker',
    status: 'running',
    managed: !!r.managed,
    cliTool: r.cli_tool,
    cliStatus: r.cli_status as CliStatus,
    virtualKey: r.virtual_key,
    gatewayConfigured: !!r.gateway_configured,
    matchedBy: r.matched_by,
    lastProbeAt: r.last_probe_at,
    modelOverrides: parseOverrides(r.model_overrides),
    createdAt: r.created_at,
  };
}

/** Virtual key generation rule (design doc 3.2): nm_<first 8 chars of container_id> */
export function virtualKeyFor(containerId: string): string {
  return `nm_${containerId.slice(0, 8)}`;
}

export const containersRepo = {
  get(id: string): AnmContainer | null {
    const row = db.prepare('SELECT * FROM containers WHERE id = ?').get(id) as Row | undefined;
    return row ? toDomain(row) : null;
  },

  list(): AnmContainer[] {
    const rows = db.prepare('SELECT * FROM containers ORDER BY managed DESC, name ASC').all() as Row[];
    return rows.map(toDomain);
  },

  listManaged(): AnmContainer[] {
    const rows = db.prepare('SELECT * FROM containers WHERE managed = 1').all() as Row[];
    return rows.map(toDomain);
  },

  /** Upsert based on Docker facts, preserving managed status and CLI status */
  upsert(input: { id: string; name: string; image: string; nodeId: string; createdAt: string }): AnmContainer {
    const existing = this.get(input.id);
    if (!existing) {
      db.prepare(
        `INSERT INTO containers (id, name, image, node_id, managed, cli_status, created_at)
         VALUES (?,?,?,?,0,'unknown',?)`,
      ).run(input.id, input.name, input.image, input.nodeId, input.createdAt);
    } else {
      db.prepare('UPDATE containers SET name = ?, image = ?, node_id = ? WHERE id = ?').run(
        input.name,
        input.image,
        input.nodeId,
        input.id,
      );
    }
    return this.get(input.id)!;
  },

  patch(
    id: string,
    patch: Partial<{
      managed: boolean;
      cliTool: string | null;
      cliStatus: CliStatus;
      virtualKey: string | null;
      gatewayConfigured: boolean;
      matchedBy: string | null;
      lastProbeAt: string | null;
      modelOverrides: AnmContainer['modelOverrides'];
    }>,
  ): AnmContainer {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    const push = (k: string, v: string | number | null) => {
      sets.push(`${k} = ?`);
      vals.push(v);
    };
    if (patch.managed !== undefined) push('managed', patch.managed ? 1 : 0);
    if (patch.cliTool !== undefined) push('cli_tool', patch.cliTool);
    if (patch.cliStatus !== undefined) push('cli_status', patch.cliStatus);
    if (patch.virtualKey !== undefined) push('virtual_key', patch.virtualKey);
    if (patch.gatewayConfigured !== undefined) push('gateway_configured', patch.gatewayConfigured ? 1 : 0);
    if (patch.matchedBy !== undefined) push('matched_by', patch.matchedBy);
    if (patch.lastProbeAt !== undefined) push('last_probe_at', patch.lastProbeAt);
    if (patch.modelOverrides !== undefined) push('model_overrides', JSON.stringify(patch.modelOverrides));
    if (sets.length) db.prepare(`UPDATE containers SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.get(id)!;
  },

  findByVirtualKey(key: string): AnmContainer | null {
    const row = db.prepare('SELECT * FROM containers WHERE virtual_key = ?').get(key) as Row | undefined;
    return row ? toDomain(row) : null;
  },

  remove(id: string): void {
    db.prepare('DELETE FROM containers WHERE id = ?').run(id);
  },

  /** Overlay the runtime status from Docker onto the domain object */
  withRuntimeStatus(c: AnmContainer, status: ContainerStatus): AnmContainer {
    return { ...c, status };
  },
};

export const NOW = nowIso;
