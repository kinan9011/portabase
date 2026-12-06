"use server";

import {appDb} from "@/fork/db/handle";
import {fileKeyProvider} from "@/fork/keys";
import {getForkPrincipal} from "@/fork/principal";
import {adoptRestoredStack, previewAdoption} from "@/fork/restore-run/adopt";
import type {RestoreRunDeps} from "@/fork/restore-run/deps";
import {approveRestorePolicy, cancelRestoreRun, cleanupRestoreRun, startRestoreRun} from "@/fork/restore-run/service";
import {getRestoreRunView, listRestoreRuns} from "@/fork/restore-run/view";
import {checkHostFacts} from "@/fork/restore-tasks/enqueue";
import {userAction} from "@/lib/safe-actions/actions";
import {getServerUrl} from "@/utils/get-server-url";
import {z} from "zod";

/**
 * Restore orchestrator server actions (W18a): thin wrappers like the W16 / W15 ones (signed-in user → service: resource-scoped capability, rate limit, locked-mode
 * gate, audit). Next's server-action origin check is the CSRF guard; there is NO API route for runs. Input is validated INSIDE the services with strict schemas;
 * the action only forwards `unknown`. The wizard UI is W18b.
 */
const deps = async (): Promise<RestoreRunDeps> => ({db: await appDb(), principal: await getForkPrincipal(), keys: fileKeyProvider, serverUrl: getServerUrl});

export const startRestoreRunAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => startRestoreRun(await deps(), parsedInput));
export const approveRestorePolicyAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => approveRestorePolicy(await deps(), parsedInput));
export const cancelRestoreRunAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => cancelRestoreRun(await deps(), parsedInput));
export const cleanupRestoreRunAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => cleanupRestoreRun(await deps(), parsedInput));
export const getRestoreRunViewAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => getRestoreRunView(await deps(), parsedInput));
export const listRestoreRunsAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => listRestoreRuns(await deps(), parsedInput));

/** #148: "Protect this stack again". Same thin shape; the services do the gating (system admin on the run and both stacks, D21, rate limit, audit). */
const adoptDeps = async () => ({db: await appDb(), principal: await getForkPrincipal()});
export const previewAdoptionAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => previewAdoption(await adoptDeps(), parsedInput));
export const adoptRestoredStackAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => adoptRestoredStack(await adoptDeps(), parsedInput));

/** #141: the wizard's machine check before planning (queue `restore_host_facts`, then poll with `taskId`). Gated like plan creation inside the service. */
export const checkHostFactsAction = userAction.inputSchema(z.unknown()).action(async ({parsedInput}) => checkHostFacts({db: await appDb(), principal: await getForkPrincipal(), keys: fileKeyProvider, serverUrl: getServerUrl}, parsedInput));
