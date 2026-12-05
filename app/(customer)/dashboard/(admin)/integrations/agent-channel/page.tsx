import type {Metadata} from "next";
import {notFound} from "next/navigation";
import {Page, PageContent, PageDescription, PageHeader, PageTitle} from "@/features/layout/components/page";
import {currentUser} from "@/lib/auth/current-user";
import {forkCan} from "@/fork/acl";
import {checkChannelTransport} from "@/fork/agent-channel/transport-policy";
import {loadAgentChannelView} from "@/fork/agent-channel/view";
import {loadRunnerView} from "@/fork/runner/view";
import {appDb} from "@/fork/db/handle";
import {forkEnv} from "@/fork/env";
import {fileKeyProvider} from "@/fork/keys";
import {currentForkMode} from "@/fork/mode";
import {forkBannerText} from "@/fork/self-check";
import {AgentChannelPanel} from "@/fork/ui/agent-channel/agent-channel-panel.client";
import {AGENT_CHANNEL} from "@/fork/ui/agent-channel/labels";
import {RunnerSection} from "@/fork/ui/runner/runner-section.client";
import {getServerUrl} from "@/utils/get-server-url";

// Agent channel page (W15b, ADR-007). System administrators only (proxy P04 hides it with a real 404 under /dashboard/integrations; this page re-checks).
// The page carries state and forms — never a credential, a task key or a bundle (strict view model).
export const dynamic = "force-dynamic";
export const metadata: Metadata = {title: AGENT_CHANNEL.page.title};

export default async function AgentChannelPage() {
    const mode = await currentForkMode();
    if (mode.mode === "off") notFound();
    const user = await currentUser();
    if (!user) notFound();
    const canManage = forkCan({systemRole: user.role}, "agents.channel.manage");
    const lockedReason = forkBannerText(mode);
    let view = null;
    let runnerView = null;
    // Runner section (#202): only with FORK_MIRRORS_ENABLED; flag off = nothing is loaded and nothing is rendered
    const runnersOn = forkEnv().FORK_MIRRORS_ENABLED;
    if (canManage) {
        let signingPublicKeyPem: string | null = null;
        try { signingPublicKeyPem = (await fileKeyProvider.signing()).publicKeyPem; } catch { /* no signing key yet: the page still renders, key rotation shows no "current" key */ }
        view = await loadAgentChannelView(await appDb(), {signingPublicKeyPem});
        if (runnersOn) runnerView = await loadRunnerView(await appDb(), {serverUrl: getServerUrl()});
    }
    const transport = checkChannelTransport(getServerUrl(), forkEnv());
    const transportReason = transport.ok ? null : transport.code === "insecure_transport" ? AGENT_CHANNEL.needsHttps : AGENT_CHANNEL.invalidUrl;
    return (
        <Page>
            <PageHeader><PageTitle>{AGENT_CHANNEL.page.title}</PageTitle></PageHeader>
            <PageDescription>{AGENT_CHANNEL.page.intro}</PageDescription>
            <PageContent>
                {canManage && view ? <AgentChannelPanel view={view} lockedReason={lockedReason} transport={transport}/> : <p className="text-sm">{AGENT_CHANNEL.page.notAdmin}</p>}
                {canManage && runnerView && <RunnerSection view={runnerView} lockedReason={lockedReason} transportReason={transportReason} canDesignate={forkCan({systemRole: user.role}, "host_role.manage")}/>}
            </PageContent>
        </Page>
    );
}
