import type { MemoryCore } from '../memory-core.js';
import { isOwnerEvolutionActor } from '../evolution/evolution-request.js';
import type { EvolutionActor } from '../types/evolution-request.js';

export interface LivenessProbe {
  readonly ok: true;
  readonly probe: 'liveness';
  readonly alive: true;
  readonly nowUtc: string;
  readonly uptimeMs: number;
}

export interface ReadinessProbe {
  readonly ok: true;
  readonly probe: 'readiness';
  readonly ready: boolean;
  readonly degraded: boolean;
  readonly checks: {
    readonly stateReadable: boolean;
    readonly tombstoneReplayCompleted: boolean;
    readonly localModelConfigured: boolean;
    readonly leakCheckerHealthy: boolean;
  };
  readonly reasons: readonly string[];
}

export interface GracefulShutdownOutcome {
  readonly ok: boolean;
  readonly accepted?: boolean;
  readonly alreadyRequested?: boolean;
  readonly atUtc?: string;
  readonly reasonCode?: string;
  readonly reasonSummary?: string;
}

export interface SupervisionSnapshot {
  readonly ok: true;
  readonly schema: 'local-supervision/v1';
  readonly generatedAtUtc: string;
  readonly readiness: ReadinessProbe;
  readonly counts: {
    readonly sources: number;
    readonly items: number;
    readonly pendingConfirmations: number;
    readonly rejections: number;
    readonly pendingFollowUps: number;
    readonly evolutionRequests: number;
  };
  readonly evolutionStatusCounts: Readonly<Record<string, number>>;
  readonly followUpStatusCounts: Readonly<Record<string, number>>;
  readonly supervisor: ReturnType<MemoryCore['summarizeSupervisorLedger']>;
  readonly shutdownRequested: boolean;
}

export type SupervisionSnapshotOutcome = SupervisionSnapshot | {
  readonly ok: false;
  readonly reasonCode: string;
  readonly reasonSummary: string;
};

/**
 * Local-first JSON interface: probes and owner-gated read-only snapshots only.
 * No socket is opened here; transport remains the local stdio bridge or a host.
 */
export class LocalDeploymentInterface {
  private readonly startedAtMs = Date.now();
  private shutdownRequested = false;
  private shutdownRequestedAtUtc: string | undefined;

  constructor(private readonly core: MemoryCore) {}

  livenessProbe(): LivenessProbe {
    return { ok: true, probe: 'liveness', alive: true, nowUtc: this.core.nowUtc(), uptimeMs: Math.max(0, Date.now() - this.startedAtMs) };
  }

  async readinessProbe(): Promise<ReadinessProbe> {
    let stateReadable = true;
    let tombstoneReplayCompleted = false;
    try {
      tombstoneReplayCompleted = this.core.readState().tombstoneReplayCompleted === true;
    } catch {
      stateReadable = false;
    }
    let leakCheckerHealthy = false;
    try { leakCheckerHealthy = await this.core.isLeakCheckerHealthy(); } catch { leakCheckerHealthy = false; }
    const localModelConfigured = this.core.isLeakCheckerConfigured();
    const reasons: string[] = [];
    if (!stateReadable) reasons.push('state_unreadable');
    if (!tombstoneReplayCompleted) reasons.push('tombstone_replay_incomplete');
    if (!localModelConfigured) reasons.push('local_model_not_configured');
    else if (!leakCheckerHealthy) reasons.push('local_model_unhealthy');
    if (this.shutdownRequested) reasons.push('shutdown_requested');
    return {
      ok: true, probe: 'readiness',
      ready: stateReadable && tombstoneReplayCompleted && !this.shutdownRequested,
      degraded: !leakCheckerHealthy,
      checks: { stateReadable, tombstoneReplayCompleted, localModelConfigured, leakCheckerHealthy },
      reasons,
    };
  }

  async supervisionSnapshot(actor: EvolutionActor): Promise<SupervisionSnapshotOutcome> {
    if (!isOwnerEvolutionActor(actor)) {
      return { ok: false, reasonCode: 'OWNER_CHANNEL_REQUIRED', reasonSummary: 'Only the authenticated owner private-chat actor may read the supervision snapshot.' };
    }
    const state = this.core.readState();
    const evolutionStatusCounts: Record<string, number> = {};
    for (const request of Object.values(state.evolutionRequests)) {
      evolutionStatusCounts[request.status] = (evolutionStatusCounts[request.status] ?? 0) + 1;
    }
    const followUpStatusCounts: Record<string, number> = {};
    for (const plan of Object.values(state.followUpPlans)) {
      followUpStatusCounts[plan.status] = (followUpStatusCounts[plan.status] ?? 0) + 1;
    }
    return {
      ok: true, schema: 'local-supervision/v1', generatedAtUtc: this.core.nowUtc(),
      readiness: await this.readinessProbe(),
      counts: {
        sources: Object.keys(state.sources).length,
        items: Object.keys(state.items).length,
        pendingConfirmations: state.confirmationQueue.filter((entry) => entry.status === 'pending').length,
        rejections: state.rejections.length,
        pendingFollowUps: state.followUpPlans === undefined ? 0 : Object.values(state.followUpPlans).filter((plan) => plan.status === 'pending').length,
        evolutionRequests: Object.keys(state.evolutionRequests).length,
      },
      evolutionStatusCounts, followUpStatusCounts,
      supervisor: this.core.summarizeSupervisorLedger(),
      shutdownRequested: this.shutdownRequested,
    };
  }

  requestGracefulShutdown(actor: EvolutionActor): GracefulShutdownOutcome {
    if (!isOwnerEvolutionActor(actor)) {
      return { ok: false, reasonCode: 'OWNER_CHANNEL_REQUIRED', reasonSummary: 'Only the authenticated owner private-chat actor may request graceful shutdown.' };
    }
    const alreadyRequested = this.shutdownRequested;
    if (!alreadyRequested) {
      this.shutdownRequested = true;
      this.shutdownRequestedAtUtc = this.core.nowUtc();
    }
    return { ok: true, accepted: true, alreadyRequested, ...(this.shutdownRequestedAtUtc !== undefined ? { atUtc: this.shutdownRequestedAtUtc } : {}) };
  }

  isShutdownRequested(): boolean { return this.shutdownRequested; }
}
