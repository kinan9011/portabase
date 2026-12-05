import {eq, isNull} from "drizzle-orm";
import {agent} from "@/db/schema/08_agent";
import type {ForkDb} from "@/fork/db/handle";
import {forkAgentEnrollment} from "@/fork/db/schema/agent-channel";
import {forkRunner} from "@/fork/db/schema/runner";
import {assertRunnerTarget, runnerIsolation} from "./service";
import {RUNNER_UI_MAX_AGE_MS, toRunnerRow, type RunnerRow, type RunnerView} from "./view-model";

/**
 * DB side of the runner panel (#202). READ-ONLY. Only the columns named below are selected, so no credential hash, task key, envelope, payload or task result can reach the page.
 * Verdicts come from the service (`assertRunnerTarget`, `runnerIsolation`), never from a re-implementation here. Agents that are neither enrolled nor designated are left out.
 */
export async function loadRunnerView(db: ForkDb, o: {serverUrl: string; now?: Date}): Promise<RunnerView> {
    const now = o.now ?? new Date();
    const rows = await db.select({
        id: agent.id, name: agent.name, enrolmentId: forkAgentEnrollment.id, runnerId: forkRunner.id, designatedAt: forkRunner.designatedAt, probeTargets: forkRunner.probeTargets,
    }).from(agent).leftJoin(forkAgentEnrollment, eq(forkAgentEnrollment.agentId, agent.id)).leftJoin(forkRunner, eq(forkRunner.agentId, agent.id)).where(isNull(agent.deletedAt)).orderBy(agent.name);
    const agents: RunnerRow[] = [];
    for (const r of rows) {
        if (!r.enrolmentId && !r.runnerId) continue;
        const designated = r.runnerId !== null;
        const el = designated ? await assertRunnerTarget(db, r.id) : null;
        const isolation = designated ? await runnerIsolation(db, r.id, {now, maxAgeMs: RUNNER_UI_MAX_AGE_MS, serverUrl: o.serverUrl}) : null;
        agents.push(toRunnerRow({
            agentId: r.id, name: r.name, enrolled: r.enrolmentId !== null, designatedAt: designated ? r.designatedAt : null, probeTargets: r.probeTargets ?? [],
            eligibility: !designated ? "not_a_runner" : el!.ok ? "ok" : el!.code, isolation,
        }));
    }
    return {agents};
}
