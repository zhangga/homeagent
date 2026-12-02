import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type {
  LarkChatSummary,
  LarkProvisioningSession,
  LarkSetupStatus,
} from "@homeagent/shared";
import type { Agent, SpaceMeta } from "@homeagent/core";
import { resolveGroupParticipationLevel } from "@homeagent/core";
import type { FeishuRuntimeStatus } from "./integrations.ts";
import type {
  FeishuGroupIntegrationView,
  FeishuIntegrationSnapshot,
} from "./feishu-integration-service.ts";
import {
  deriveFeishuConnectionProgress,
  type FeishuConnectionProgress,
} from "./feishu-connection-progress.ts";
import { feishuProgressBrowserScript } from "./feishu-progress-client.ts";
import type { FeishuExternalSharingStatus } from "./external-sharing.ts";
import {
  feishuProvisioningPollScript,
  isFeishuProvisioningActive,
  isFeishuProvisioningFailure,
} from "./feishu-provisioning-view.ts";
import { safeLarkVerificationUrl } from "./verification-url.ts";
import { flash, spaceLabel } from "./view-helpers.ts";

const GROUP_PARTICIPATION_LABELS = {
  reserved: "稳重",
  balanced: "均衡",
  active: "积极",
} as const;

function feishuProvisioningControl(
  setup: LarkSetupStatus,
  provisioning: LarkProvisioningSession,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const url = safeLarkVerificationUrl(provisioning.verificationUrl);
  const active = isFeishuProvisioningActive(provisioning.state);
  if (active) {
    return html`<div class="integration-actions">
      <span class="muted">${provisioning.state === "verifying" ? "正在验证机器人和授权…" : provisioning.message}</span>
      ${url ? html`<a class="btn" href="${url}" target="_blank" rel="noreferrer">打开飞书并确认</a>` : ""}
      ${feishuProvisioningPollScript()}
    </div>`;
  }
  const label = setup.state === "ready" && setup.verified ? "创建并切换机器人" : "一键创建并连接";
  return html`<form method="post" action="/setup/feishu/automatic" class="integration-actions">
    ${isFeishuProvisioningFailure(provisioning.state)
      ? html`<span class="muted">${provisioning.message}</span>`
      : ""}
    <input type="hidden" name="brand" value="feishu" />
    <input type="hidden" name="returnTo" value="/integrations" />
    <button type="submit">${label}</button>
  </form>`;
}

function feishuUserAuthorizationHelp(setup: LarkSetupStatus): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (!setup.appId) return html``;
  return html`<details class="integration-detail" open>
    <summary>文档与周报的用户授权</summary>
    <p class="muted">用户授权与机器人连接分别验证。读取个人文档或运行周报前，在运行 HomeAgent 的电脑上为当前应用授权：</p>
    <pre><code>${`lark-cli --profile ${setup.appId} auth login --domain docs --domain wiki --domain sheets`}</code></pre>
    <p class="muted">显示登录成功后，再运行任务。HomeAgent 固定使用上方应用，其他工具切换默认应用不会改变此绑定。</p>
  </details>`;
}

function externalSharingControl(
  sharing: FeishuExternalSharingStatus,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (sharing.state === "verified") {
    return html`<div class="integration-actions"><span class="badge ok">对外共享已验证</span><span class="muted">${sharing.verifiedGroupName ?? sharing.verifiedChatId ?? "外部群消息已收到"}</span></div>`;
  }
  if (sharing.state === "awaiting_external_message") {
    return html`<div class="integration-actions"><span class="badge degraded">等待外部群消息</span>${sharing.consoleUrl ? html`<a class="btn secondary" href="${sharing.consoleUrl}" target="_blank" rel="noreferrer">打开飞书应用</a>` : ""}<a class="btn secondary" href="/integrations">重新检查</a></div>`;
  }
  if (sharing.state === "skipped") {
    return html`<div class="integration-actions"><span class="muted">当前仅供企业内部使用</span>
      ${sharing.consoleUrl ? html`<a class="btn secondary" href="${sharing.consoleUrl}" target="_blank" rel="noreferrer">打开飞书应用</a>` : ""}
      <form method="post" action="/setup/feishu/external-sharing/start">
        <input type="hidden" name="returnTo" value="/integrations" />
        <button type="submit" class="secondary">我已提交，开始验证</button>
      </form>
    </div>`;
  }
  return html`<div class="integration-actions">
    ${sharing.consoleUrl ? html`<a class="btn secondary" href="${sharing.consoleUrl}" target="_blank" rel="noreferrer">打开当前飞书应用</a>` : ""}
    <form method="post" action="/setup/feishu/external-sharing/start">
      <input type="hidden" name="returnTo" value="/integrations" />
      <button type="submit">开始对外共享验证</button>
    </form>
  </div>`;
}

function feishuAvatarControl(
  available: boolean,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<div class="integration-row">
    <div>
      <strong>HomeAgent 品牌头像</strong>
      <div class="muted">下载后请在飞书开放平台手动上传；HomeAgent 不会自动修改当前飞书应用。</div>
    </div>
    ${available
      ? html`<a class="btn secondary"
          href="/brand/homeagent-feishu-avatar.png"
          download="HomeAgent-Feishu-Avatar.png">下载头像 PNG</a>`
      : html`<span class="muted">本地头像资源不可用，请检查安装资源。</span>`}
  </div>`;
}

export function feishuGroupConnectView(input: {
  candidates: LarkChatSummary[];
  botName: string;
  flashMsg?: string;
}): HtmlEscapedString | Promise<HtmlEscapedString> {
  return html`<div class="integration-shell">
    <div class="integration-page-head">
      <div>
        <h1>请求群管理员确认</h1>
        <p class="subtitle">选择 ${input.botName} 已加入的飞书群，机器人会在群里发出确认提示。群主或管理员确认前不会读取或记录群消息。</p>
      </div>
      <a class="btn secondary" href="/integrations">返回飞书连接</a>
    </div>
    ${flash(input.flashMsg)}
    ${input.candidates.length > 0
      ? html`<form method="post" action="/integrations/groups/connect" class="card stack integration-connect-card">
          <div class="field">
            <label for="connect-feishu-group">飞书群</label>
            <select id="connect-feishu-group" name="chatId" required>
              ${input.candidates.map((chat) =>
                html`<option value="${chat.chatId}">${chat.name || chat.chatId}${chat.external ? " · 外部群" : ""}</option>`
              )}
            </select>
            <div class="hint">发送前会再次确认机器人仍在群内。</div>
          </div>
          <div class="callout">
            <strong>群内确认后才启用</strong>
            <div class="hint">请群主或管理员在群里发送 <strong>@${input.botName} 启用群聊</strong>。启用后，机器人默认只在被 @ 时回复，并使用话题回复。可以在「飞书连接」里调整。</div>
          </div>
          <div class="actions">
            <button type="submit">发送确认提示</button>
            <a class="btn secondary" href="/integrations">取消</a>
          </div>
        </form>`
      : html`<div class="empty">
          <strong>没有需要发起确认的群</strong>
          <p>请先把 ${input.botName} 加入飞书群。待确认和已启用的群不会重复出现。</p>
        </div>`}
  </div>`;
}

export interface IntegrationsViewInput {
  botName: string;
  botOpenId: string;
  setup: LarkSetupStatus;
  provisioning: LarkProvisioningSession;
  restartRequired: boolean;
  runtime?: FeishuRuntimeStatus;
  externalSharing: FeishuExternalSharingStatus;
  groups: SpaceMeta[];
  agents: Agent[];
  brandAvatarAvailable: boolean;
  integration?: FeishuIntegrationSnapshot;
  flashMsg?: string;
}

export function integrationsView(
  input: IntegrationsViewInput,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  if (input.integration) {
    return integrationsControlCenterView(input, input.integration);
  }
  const {
    botName,
    botOpenId,
    setup,
    provisioning,
    restartRequired,
    runtime,
    externalSharing,
    groups,
    agents,
    flashMsg,
  } = input;
  const teamAgents = agents.filter((agent) => agent.visibility === "Team");
  const shownBotName = setup.botName ?? botName;
  const shownBotOpenId = setup.botOpenId ?? botOpenId;
  const agentName = (id?: string) => teamAgents.find((a) => a.id === id)?.name;
  const runtimeFailed = runtime?.consumers.some((consumer) => consumer.state === "failed") ?? false;
  const runtimeBadge = restartRequired
    ? html`<span class="badge degraded">需要重启</span>`
    : runtimeFailed
      ? html`<span class="badge down">消息监听异常</span>`
      : runtime?.ready
        ? html`<span class="badge ok">消息监听已就绪</span>`
        : html`<span class="badge degraded">等待连接</span>`;
  const runtimeRecovery = restartRequired
    ? html`<a class="btn secondary" href="/health">前往运行状态重启</a>`
    : runtimeFailed
      ? html`<a class="btn secondary" href="/health">前往运行状态恢复</a>`
      : "";

  const groupCards = groups.length
    ? groups.map((g) => {
        const enc = encodeURIComponent(g.id);
        const assigned = agentName(g.agentId) ?? "默认";
        const replyMode = (g.replyInThread ?? true) ? "Topic reply" : "普通回复";
        const legacyRespondAll = g.participationLevel === undefined && g.mentionsOnly === false;
        const participationLevel = legacyRespondAll
          ? "active"
          : resolveGroupParticipationLevel(g);
        const participationMode = legacyRespondAll
          ? "响应全部（旧配置）"
          : `活跃度：${GROUP_PARTICIPATION_LABELS[participationLevel]}`;
        const agentOpts = [
          html`<option value="" ${!g.agentId ? "selected" : ""}>默认（全局）</option>`,
          ...teamAgents.map(
            (a) => html`<option value="${a.id}" ${a.id === g.agentId ? "selected" : ""}>${a.name}</option>`,
          ),
        ];
        return html`<div class="card">
          <div class="row">
            <div>
              <div style="font-weight:600">${spaceLabel(g)}</div>
              <div class="muted">${assigned} · ${replyMode} · ${participationMode}</div>
              <div class="muted">Bot ${g.chatId ?? g.id}</div>
            </div>
          </div>
          <form method="post" action="/integrations/groups/${enc}" class="stack" style="margin-top:12px">
            <div class="grid2">
              <div class="field">
                <label>群名称</label>
                <input type="text" name="name" value="${g.name ?? ""}" placeholder="${g.id}" />
              </div>
              <div class="field">
                <label>指定 Agent</label>
                <select name="agentId">${agentOpts}</select>
              </div>
            </div>
            <div class="toggle-row">
              <div><strong>Topic reply</strong><div class="hint">在话题/分组内回复（飞书 thread）</div></div>
              <label class="switch"><input type="checkbox" name="replyInThread" ${(g.replyInThread ?? true) ? "checked" : ""} /><span class="slider"></span></label>
            </div>
            <div class="field">
              <label>机器人活跃度</label>
              <select name="participationLevel">
                <option value="reserved" ${participationLevel === "reserved" ? "selected" : ""}>稳重 — 只参与明确提问和高价值请求</option>
                <option value="balanced" ${participationLevel === "balanced" ? "selected" : ""}>均衡 — 也参与求建议、问题讨论和重要补充</option>
                <option value="active" ${participationLevel === "active" ? "selected" : ""}>积极 — 更愿意补充观点、提示风险和追问</option>
              </select>
              <div class="hint">活跃度越高，机器人越可能回答未 @ 的群消息；明确 @ 其他成员时仍不插话。敏感权限已在创建时申请，若企业尚未批准，则只能收到 @ 消息。</div>
            </div>
            <div class="actions">
              <button type="submit">保存群设置</button>
              <button type="submit" class="secondary" formaction="/integrations/groups/${enc}/test">发送测试消息</button>
            </div>
          </form>
        </div>`;
      })
    : [html`<div class="empty">还没有群空间。把机器人加入飞书群即可出现在这里。</div>`];

  return html`<h1>飞书连接</h1>
    <p class="subtitle">创建机器人、确认群聊，并管理每个已启用群的回答方式。</p>
    ${flash(flashMsg)}

    <section class="card integration-card">
      <div class="integration-row">
        <div>
          <strong>飞书机器人</strong>
          <div class="muted">接收群消息、发送回答，并建立群知识空间。</div>
        </div>
        ${setup.state === "ready" && setup.verified
          ? html`<div class="connection-pill"><span><span class="dot"></span>${shownBotName || "已连接机器人"}</span><span class="muted">${restartRequired ? "待启用" : "当前"}</span></div>`
          : feishuProvisioningControl(setup, provisioning)}
      </div>
      ${setup.state === "ready" && setup.verified ? html`<div class="integration-row">
        <div>
          <strong>${shownBotName || "已连接机器人"}</strong>
          <div class="muted">${setup.appId ?? ""}${shownBotOpenId ? ` · ${shownBotOpenId}` : ""}</div>
        </div>
        ${feishuProvisioningControl(setup, provisioning)}
      </div>` : ""}
      <div class="integration-row">
        <div>
          <strong>飞书群聊</strong>
          <div class="muted">机器人加入群后等待群主或管理员确认，确认后才建立工作空间。</div>
        </div>
        <div class="integration-actions">${runtimeBadge}${runtimeRecovery}</div>
      </div>
      ${setup.state === "ready" && setup.verified && setup.brand !== "lark" ? html`<div class="integration-row">
        <div>
          <strong>对外共享</strong>
          <div class="muted">允许机器人加入外部群，并接受外部用户私聊。</div>
        </div>
        ${externalSharingControl(externalSharing)}
      </div>` : ""}
      ${feishuAvatarControl(input.brandAvatarAvailable)}
      <div class="integration-detail">
        <div class="muted">首次确认会申请完整权限：消息收发、群消息读取、附件、表情、群信息和两条事件订阅。企业管理员可能需要在这次确认中批准敏感权限；上述权限无需事后进入开放平台补配置。手动连接已有应用时仍需自行确认权限。对外共享由飞书限制在版本发布流程中：创建版本时开启“允许机器人被添加到外部群中使用”和“允许外部用户与机器人单聊”，再提交发布并完成管理员审批。</div>
      </div>
      ${feishuUserAuthorizationHelp(setup)}
    </section>

    <h2>已连接群聊</h2>
    ${groupCards}

    <details class="card">
      <summary style="cursor:pointer;font-weight:600">更多设置</summary>
      <div class="muted" style="margin:10px 0 6px">手动连接已有应用，或重新验证当前 lark-cli 配置。</div>
      <div class="muted" style="margin:0 0 14px">若一键创建未完成，请回到上方重试；只有手动应用缺少配置时，才需要在对应开发者后台补齐权限和事件订阅。</div>
      <form method="post" action="/integrations/bot/setup" class="stack">
        <div class="field">
          <label>应用平台</label>
          <select name="brand"><option value="feishu">飞书</option><option value="lark"${setup.brand === "lark" ? " selected" : ""}>Lark</option></select>
        </div>
        <div class="grid2">
          <div class="field">
            <label>App ID</label>
            <input type="text" name="appId" placeholder="cli_..." required autocomplete="off" />
          </div>
          <div class="field">
            <label>App Secret</label>
            <input type="password" name="appSecret" required autocomplete="new-password" />
          </div>
        </div>
        <div class="actions"><button type="submit" class="secondary">手动连接已有应用</button><button type="submit" class="secondary" formnovalidate formaction="/integrations/bot/verify">只验证现有配置</button></div>
      </form>
    </details>`;
}

function integrationsControlCenterView(
  input: IntegrationsViewInput,
  snapshot: FeishuIntegrationSnapshot,
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const progress = deriveFeishuConnectionProgress({
    bot: snapshot.bot,
    activeIdentity: snapshot.activeIdentity,
    runtime: snapshot.runtime,
    capability: snapshot.capability,
    groups: snapshot.groups.map((group) => ({
      ...group.binding,
      state: group.state,
    })),
  });
  const nextSpace = progress.nextAction.spaceId;
  const nextGroup = nextSpace
    ? snapshot.groups.find((group) => group.binding.spaceId === nextSpace)
    : undefined;
  const nextGroupLabel = nextGroup?.space?.name
    || nextGroup?.chat?.name
    || nextGroup?.binding.chatId
    || nextSpace;
  const nextTitle = progress.nextAction.kind === "test_group"
    ? `测试「${nextGroupLabel}」`
    : progress.nextAction.kind === "connect_bot"
      ? "连接飞书 Bot"
      : progress.nextAction.kind === "verify_bot"
        ? "验证飞书 Bot"
        : progress.nextAction.kind === "recover_runtime"
          ? "恢复飞书消息监听"
          : progress.nextAction.kind === "restart_runtime"
            ? "重启并加载新 Bot"
            : progress.nextAction.kind === "wait_for_confirmation"
              ? `等待「${nextGroupLabel}」管理员确认`
              : progress.nextAction.kind === "reconnect_group"
                ? `重新连接「${nextGroupLabel}」`
                : progress.nextAction.kind === "connect_group"
                  ? "连接一个群聊"
                  : progress.nextAction.kind === "none"
                    ? "飞书连接已完成"
                    : "检查飞书连接";
  const nextDescription = progress.nextAction.kind === "test_group"
    ? "管理员已确认启用。发送一条测试消息，成功后该群即完成连接。"
    : progress.nextAction.kind === "connect_bot"
      ? "先创建或连接 Bot，群聊闭环才可以开始。"
      : progress.nextAction.kind === "verify_bot"
        ? "重新验证当前应用身份和权限后再继续群聊连接。"
        : progress.nextAction.kind === "recover_runtime"
          ? "历史连接结果仍然保留；先恢复当前消息消费者。"
          : progress.nextAction.kind === "restart_runtime"
            ? "当前运行中的消费者仍在使用旧身份，重启后再继续。"
            : progress.nextAction.kind === "wait_for_confirmation"
              ? "确认完成后会进入待测试状态，不会自动发送测试消息。"
              : progress.nextAction.kind === "reconnect_group"
                ? "Bot 身份已变化，需要由群管理员重新确认后再测试。"
                : progress.nextAction.kind === "connect_group"
                  ? "选择 Bot 已加入的群，由群管理员确认后再完成测试。"
                  : "当前群聊已经过成功测试；后续运行异常不会抹除这份完成记录。";
  const actionVisible = (
    kind: FeishuConnectionProgress["nextAction"]["kind"],
  ) => progress.nextAction.kind === kind;
  const progressCard = html`<section
    class="card integration-progress"
    data-feishu-progress-root
    data-feishu-next-action="${progress.nextAction.kind}"
    data-next-space="${nextSpace ?? ""}"
    data-feishu-revision="${progress.revision}"
    data-poll-after="${progress.pollAfterMs ?? ""}"
  >
    <div>
      <div class="eyebrow">当前下一步</div>
      <strong data-feishu-title>${nextTitle}</strong>
      <div class="muted" data-feishu-description>${nextDescription}</div>
    </div>
    <div class="integration-actions" data-feishu-actions>
      ${actionVisible("connect_bot")
        ? html`<a class="btn" href="#feishu-bot" data-feishu-action="connect_bot">连接 Bot</a>`
        : html`<a class="btn" href="#feishu-bot" data-feishu-action="connect_bot" hidden>连接 Bot</a>`}
      ${actionVisible("verify_bot")
        ? html`<form method="post" action="/integrations/bot/verify" data-feishu-action="verify_bot"><button type="submit">重新验证</button></form>`
        : html`<form method="post" action="/integrations/bot/verify" data-feishu-action="verify_bot" hidden><button type="submit">重新验证</button></form>`}
      ${actionVisible("restart_runtime")
        ? html`<a class="btn" href="/health" data-feishu-action="restart_runtime">前往重启</a>`
        : html`<a class="btn" href="/health" data-feishu-action="restart_runtime" hidden>前往重启</a>`}
      ${actionVisible("recover_runtime")
        ? html`<a class="btn" href="/health" data-feishu-action="recover_runtime">前往恢复</a>`
        : html`<a class="btn" href="/health" data-feishu-action="recover_runtime" hidden>前往恢复</a>`}
      ${actionVisible("connect_group")
        ? html`<a class="btn" href="/integrations/groups/connect" data-feishu-action="connect_group">选择群聊</a>`
        : html`<a class="btn" href="/integrations/groups/connect" data-feishu-action="connect_group" hidden>选择群聊</a>`}
      <button type="button" data-feishu-action="reconnect_group" data-feishu-scroll-group ${actionVisible("reconnect_group") ? "" : "hidden"}>重新连接</button>
      <button type="button" data-feishu-action="test_group" data-feishu-scroll-group ${actionVisible("test_group") ? "" : "hidden"}>发送测试消息</button>
      <button type="button" class="secondary" data-feishu-action="wait_for_confirmation" data-feishu-scroll-group ${actionVisible("wait_for_confirmation") ? "" : "hidden"}>查看确认状态</button>
      ${actionVisible("none")
        ? html`<span class="badge ok" data-feishu-action="none">已完成</span>`
        : html`<span class="badge ok" data-feishu-action="none" hidden>已完成</span>`}
    </div>
  </section>`;
  const setup = snapshot.bot;
  const runtimeFailed =
    snapshot.runtime?.consumers.some((consumer) => consumer.state === "failed")
    ?? false;
  const runtimeBadge = snapshot.restartRequired
    ? html`<span class="badge degraded" data-feishu-bot-stage>需要重启</span>`
    : runtimeFailed
      ? html`<span class="badge down" data-feishu-bot-stage>消息监听异常</span>`
      : snapshot.runtime?.ready
        ? html`<span class="badge ok" data-feishu-bot-stage>正在运行</span>`
        : html`<span class="badge degraded" data-feishu-bot-stage>未启动</span>`;
  const capabilityBadge = snapshot.capability === "available"
    ? html`<span class="badge ok">完整群消息可用</span>`
    : snapshot.capability === "unavailable"
      ? html`<span class="badge degraded">仅 @ 消息可用</span>`
      : html`<span class="badge degraded">权限状态未知</span>`;
  const runtimeRecovery = snapshot.restartRequired
    ? html`<div class="degraded-note">Bot 配置已变化或刚恢复连接，需要重启服务后消息消费者才会使用当前身份。
        <a class="btn secondary" href="/health">前往运行状态重启</a>
      </div>`
    : runtimeFailed
      ? html`<div class="degraded-note">飞书消息监听异常，请到运行状态查看并恢复消费者。
          <a class="btn secondary" href="/health">前往运行状态恢复</a>
        </div>`
      : "";
  const capabilityRecovery = snapshot.capability === "unavailable"
    ? html`<div class="degraded-note">
        <strong>缺少完整群消息权限</strong>
        <div>当前只能可靠处理 @ Bot 的群消息。请在飞书应用中确认群消息权限和版本发布状态，再重新检查。</div>
        <div class="actions" style="margin-top:10px">
          ${setup.brand !== "lark" && input.externalSharing.consoleUrl
            ? html`<a class="btn secondary" href="${input.externalSharing.consoleUrl}" target="_blank" rel="noreferrer">打开飞书应用并检查权限</a>`
            : ""}
          <form method="post" action="/integrations/bot/verify"><button class="secondary" type="submit">重新检查权限</button></form>
        </div>
      </div>`
    : snapshot.capability === "unknown"
      ? html`<div class="degraded-note">
          <strong>权限检测失败</strong>
          <div>HomeAgent 暂时无法确认完整群消息权限；不会据此开放未 @ 消息的响应方式。</div>
          <div class="actions" style="margin-top:10px">
            <form method="post" action="/integrations/bot/verify"><button class="secondary" type="submit">重新检查权限</button></form>
            <a class="btn secondary" href="/health">前往运行状态</a>
          </div>
        </div>`
      : "";
  const cards = snapshot.groups.length > 0
    ? snapshot.groups.map((group) =>
        integrationGroupCard(
          group,
          snapshot,
          progress.groups.find((item) =>
            item.spaceId === group.binding.spaceId
          )!,
        )
      )
    : [html`<div class="empty integration-empty">
        <strong>还没有发现群聊</strong>
        <p>把 Bot 加入飞书群后，HomeAgent 会登记为待确认，并请群主或管理员在群内启用。</p>
      </div>`];

  return html`<style>${raw(`
    .integration-console { --paper:#fffdf8; --ink:#25231f; --line:#e7e0d4; color:var(--ink); }
    .integration-console .console-head { display:flex; justify-content:space-between; gap:20px; align-items:flex-end; margin-bottom:18px; }
    .integration-console .eyebrow { font:600 11px/1.2 ui-monospace,monospace; letter-spacing:.16em; color:#8a623a; margin-bottom:8px; }
    .integration-console .bot-console { background:var(--paper); border-color:var(--line); box-shadow:0 10px 28px rgba(74,58,35,.05); }
    .integration-console .integration-progress { display:flex; justify-content:space-between; align-items:center; gap:18px; border:2px solid #d5a15f; background:#fff8ed; }
    .integration-console .bot-title { display:flex; align-items:center; gap:12px; }
    .integration-console .bot-mark { width:38px; height:38px; display:grid; place-items:center; border-radius:10px; background:#2f5f52; color:#fff; font-weight:700; }
    .integration-console .console-facts { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
    .integration-console .group-grid { display:grid; gap:12px; }
    .integration-console .group-card { border-color:var(--line); background:#fff; }
    .integration-console .group-head { display:flex; justify-content:space-between; gap:16px; align-items:flex-start; }
    .integration-console .group-summary { display:flex; flex-wrap:wrap; gap:7px; margin-top:7px; color:#756d61; font-size:12px; }
    .integration-console .group-summary span { padding:2px 7px; border:1px solid var(--line); border-radius:999px; background:var(--paper); }
    .integration-console details.policy-details { border-top:1px solid var(--line); margin-top:14px; padding-top:12px; }
    .integration-console details.policy-details summary { cursor:pointer; color:#5f564a; font-weight:600; }
    .integration-console .degraded-note { margin:12px 0 0; padding:9px 11px; background:#fff7df; border:1px solid #ecd9a4; border-radius:8px; color:#75551a; font-size:13px; }
    .integration-console .integration-empty { border:1px dashed var(--line); border-radius:10px; background:var(--paper); }
    @media (max-width:720px) { .integration-console .console-head,.integration-console .group-head { align-items:flex-start; flex-direction:column; } }
  `)}</style>
  <div class="integration-console">
    <div class="console-head">
      <div>
        <div class="eyebrow">FEISHU CONTROL CENTER</div>
        <h1>飞书连接</h1>
        <p class="subtitle">Bot 入群后由群主或管理员确认启用；确认前不读取群消息。</p>
      </div>
      <a class="btn" href="/integrations/groups/connect">请求群确认</a>
    </div>
    ${flash(input.flashMsg)}
    ${progressCard}
    <div class="degraded-note" data-feishu-refresh-warning hidden>
      连接状态暂时无法更新，请手动刷新页面。
    </div>

    <section
      class="card bot-console"
      id="feishu-bot"
      data-feishu-bot
      data-feishu-stage="${progress.bot.stage}"
      data-feishu-health="${progress.bot.health}"
      data-feishu-capability="${progress.bot.capability}"
    >
      <div class="integration-row">
        <div>
          <div class="bot-title">
            <span class="bot-mark">飞</span>
            <div>
              <strong>${setup.botName || input.botName || "飞书 Bot"}</strong>
              <div class="muted">${setup.appId ?? "尚未配置应用"}${setup.botOpenId ? ` · ${setup.botOpenId}` : ""}</div>
            </div>
          </div>
          <div class="console-facts">${runtimeBadge}${capabilityBadge}</div>
        </div>
        <div class="integration-actions">
          ${setup.state === "ready" && setup.verified
            ? html`<form method="post" action="/integrations/bot/verify"><button class="secondary" type="submit">重新验证</button></form>
              <form method="post" action="/integrations/bot/disconnect" onsubmit="return confirm('在 HomeAgent 中停用当前 Bot？凭据和知识不会删除。')">
                <button class="danger" type="submit">停用 Bot</button>
              </form>`
            : feishuProvisioningControl(setup, input.provisioning)}
        </div>
      </div>
      ${runtimeRecovery}
      ${capabilityRecovery}
      ${feishuUserAuthorizationHelp(setup)}
      ${feishuAvatarControl(input.brandAvatarAvailable)}
      ${setup.state === "ready" && setup.verified && setup.brand !== "lark"
        ? html`<div class="integration-row"><div><strong>对外共享</strong><div class="muted">允许加入外部群和接受外部用户私聊。</div></div>${externalSharingControl(input.externalSharing)}</div>`
        : ""}
    </section>

    <div class="console-head">
      <div><h2>群聊连接</h2><p class="subtitle">待确认群不会被收录；断开也不会删除已有知识、任务、提醒或学习计划。</p></div>
      <span class="muted">${snapshot.groups.filter((group) => group.state === "active").length} 个已启用 · ${snapshot.groups.filter((group) => group.state === "pending_confirmation").length} 个待确认</span>
    </div>
    <div class="group-grid">${cards}</div>

    <details class="card">
      <summary style="cursor:pointer;font-weight:600">更多 Bot 设置</summary>
      <div class="muted" style="margin:10px 0 14px">手动连接已有应用或创建并切换机器人。身份变更需要重启服务。</div>
      ${feishuProvisioningControl(setup, input.provisioning)}
      <form method="post" action="/integrations/bot/setup" class="stack" style="margin-top:14px">
        <div class="field">
          <label>应用平台</label>
          <select name="brand">
            <option value="feishu"${setup.brand === "lark" ? "" : " selected"}>飞书</option>
            <option value="lark"${setup.brand === "lark" ? " selected" : ""}>Lark</option>
          </select>
        </div>
        <div class="grid2">
          <div class="field"><label>App ID</label><input type="text" name="appId" placeholder="cli_..." required autocomplete="off" /></div>
          <div class="field"><label>App Secret</label><input type="password" name="appSecret" required autocomplete="new-password" /></div>
        </div>
        <button type="submit" class="secondary">手动连接已有应用</button>
      </form>
    </details>
    <script>${raw(feishuProgressBrowserScript(progress))}</script>
  </div>`;
}

function integrationGroupCard(
  group: FeishuGroupIntegrationView,
  snapshot: FeishuIntegrationSnapshot,
  progress: FeishuConnectionProgress["groups"][number],
): HtmlEscapedString | Promise<HtmlEscapedString> {
  const binding = group.binding;
  const space = group.space;
  const encodedSpace = encodeURIComponent(binding.spaceId);
  const modeLabel = binding.responseMode === "mentions_only"
    ? "仅 @ 回复"
    : binding.responseMode === "all_messages"
      ? "响应所有消息"
      : `智能参与 · ${GROUP_PARTICIPATION_LABELS[binding.participationLevel ?? "balanced"]}`;
  const stateBadge = group.state === "active"
    ? html`<span class="badge ok">已连接</span>`
    : group.state === "pending_confirmation"
      ? html`<span class="badge degraded">等待群管理员确认</span>`
    : group.state === "disconnected"
      ? html`<span class="badge degraded">已断开</span>`
      : html`<span class="badge degraded">需要重连</span>`;
  const canUseFullMessages = snapshot.capability === "available";
  const agentOptions = [
    html`<option value="" ${!space?.agentId ? "selected" : ""}>默认（全局）</option>`,
    ...snapshot.agents.map((agent) =>
      html`<option value="${agent.id}" ${agent.id === space?.agentId ? "selected" : ""}>${agent.name}</option>`
    ),
  ];
  if (group.state !== "active") {
    const displayName = space?.name || group.chat?.name || binding.chatId;
    if (group.state === "pending_confirmation") {
      const prompt = binding.confirmationPrompt;
      const promptLabel = prompt?.status === "sent"
        ? `提示已发送 · ${new Date(prompt.lastAttemptAt).toISOString()}`
        : prompt?.status === "failed"
          ? "提示发送失败，可手动重试"
          : prompt?.status === "attempting"
            ? "提示发送中"
            : "尚未发送提示";
      const botName = snapshot.bot.botName || "HomeAgent";
      return html`<article
        class="card group-card"
        id="feishu-group-${encodedSpace}"
        data-space-id="${binding.spaceId}"
        data-feishu-stage="${progress.stage}"
        data-completed-at="${progress.completedAt ?? ""}"
      >
        <div class="group-head">
          <div><strong>${displayName}</strong><div class="muted">${binding.chatId}</div></div>
          ${stateBadge}
        </div>
        <div class="group-summary"><span>发现于 ${new Date(binding.createdAt).toISOString()}</span><span>${promptLabel}</span></div>
        <div class="group-summary" data-feishu-closure>
          <span data-feishu-group-stage>等待群管理员确认</span>
          <span data-feishu-group-completed hidden></span>
          ${progress.health === "degraded"
            ? html`<span data-feishu-group-health>当前运行异常</span>`
            : progress.health === "limited"
              ? html`<span data-feishu-group-health>当前能力受限</span>`
              : html`<span data-feishu-group-health hidden></span>`}
        </div>
        <div class="degraded-note">请群主或管理员在群内发送“@${botName} 启用群聊”。确认前不会读取、记录或回复普通群消息。</div>
        <div class="actions" style="margin-top:14px">
          <form method="post" action="/integrations/groups/${encodedSpace}/confirmation"><button type="submit">重新发送提示</button></form>
          <form method="post" action="/integrations/groups/${encodedSpace}/ignore" onsubmit="return confirm('忽略该群？之后重新入群也不会自动启用。')"><button type="submit" class="danger">忽略此群</button></form>
          <form method="post" action="/integrations/groups/${encodedSpace}/test" data-feishu-group-test data-feishu-poll-test hidden><button type="submit">测试连接</button></form>
        </div>
      </article>`;
    }
    return html`<article
      class="card group-card"
      id="feishu-group-${encodedSpace}"
      data-space-id="${binding.spaceId}"
      data-feishu-stage="${progress.stage}"
      data-completed-at="${progress.completedAt ?? ""}"
    >
      <div class="group-head">
        <div><strong>${displayName}</strong><div class="muted">${binding.chatId}</div></div>
        ${stateBadge}
      </div>
      <div class="group-summary"><span>${modeLabel}</span>${space ? html`<span>知识空间保留</span>` : ""}</div>
      <div class="group-summary" data-feishu-closure>
        <span data-feishu-group-stage>${progress.stage === "needs_reconnect" ? "需要重新确认" : "已断开"}</span>
        <span data-feishu-group-completed hidden></span>
        ${progress.health === "degraded"
          ? html`<span data-feishu-group-health>当前运行异常</span>`
          : progress.health === "limited"
            ? html`<span data-feishu-group-health>当前能力受限</span>`
            : html`<span data-feishu-group-health hidden></span>`}
      </div>
      <form method="post" action="/integrations/groups/connect" class="actions" style="margin-top:14px">
        <input type="hidden" name="chatId" value="${binding.chatId}" />
        <button type="submit">请求群管理员确认</button>
      </form>
      <form method="post" action="/integrations/groups/${encodedSpace}/test" data-feishu-group-test data-feishu-poll-test hidden><button type="submit">测试连接</button></form>
    </article>`;
  }
  return html`<article
    class="card group-card"
    id="feishu-group-${encodedSpace}"
    data-space-id="${binding.spaceId}"
    data-feishu-stage="${progress.stage}"
    data-completed-at="${progress.completedAt ?? ""}"
  >
    <div class="group-head">
      <div>
        <strong>${space?.name || binding.chatId}</strong>
        <div class="muted">${binding.chatId}</div>
        <div class="group-summary"><span>${modeLabel}</span><span>${binding.replyInThread ? "Topic reply" : "普通回复"}</span><span>${space?.agentId ? "指定 Agent" : "默认 Agent"}</span></div>
      </div>
      ${stateBadge}
    </div>
    <div class="group-summary" data-feishu-closure>
      <span data-feishu-group-stage>${progress.stage === "complete" ? "连接已验证" : "等待测试"}</span>
      ${progress.completedAt
        ? html`<span data-feishu-group-completed>验证于 ${new Date(progress.completedAt).toISOString()}</span>`
        : html`<span data-feishu-group-completed hidden></span>`}
      ${progress.health === "degraded"
        ? html`<span data-feishu-group-health>当前运行异常</span>`
        : progress.health === "limited"
          ? html`<span data-feishu-group-health>当前能力受限</span>`
          : html`<span data-feishu-group-health hidden></span>`}
    </div>
    ${group.degraded
      ? html`<div class="degraded-note">当前应用无法确认完整群消息权限；现有策略保留，但运行时可能只能收到 @ Bot 的消息。</div>`
      : ""}
    <form method="post" action="/integrations/groups/${encodedSpace}" class="stack">
      <div class="field" style="margin-top:14px">
        <label>响应方式</label>
        <select name="responseMode">
          <option value="mentions_only" ${binding.responseMode === "mentions_only" ? "selected" : ""}>仅在 @ Bot 时回复</option>
          <option value="smart" ${binding.responseMode === "smart" ? "selected" : ""} ${canUseFullMessages || binding.responseMode === "smart" ? "" : "disabled"}>智能参与群聊</option>
          <option value="all_messages" ${binding.responseMode === "all_messages" ? "selected" : ""} ${canUseFullMessages || binding.responseMode === "all_messages" ? "" : "disabled"}>响应所有消息</option>
        </select>
      </div>
      <details class="policy-details">
        <summary>更多设置</summary>
        <div class="grid2" style="margin-top:14px">
          <div class="field"><label>群名称</label><input type="text" name="name" value="${space?.name ?? ""}" /></div>
          <div class="field"><label>指定 Agent</label><select name="agentId">${agentOptions}</select></div>
          <div class="field"><label>智能活跃度</label>
            <select name="participationLevel">
              ${(["reserved", "balanced", "active"] as const).map((level) =>
                html`<option value="${level}" ${level === (binding.participationLevel ?? "balanced") ? "selected" : ""}>${GROUP_PARTICIPATION_LABELS[level]}</option>`
              )}
            </select>
          </div>
          <label class="toggle-row compact-toggle"><span><strong>Topic reply</strong><span class="hint">在飞书话题内回复</span></span><span class="switch"><input type="checkbox" name="replyInThread" ${binding.replyInThread ? "checked" : ""} /><span class="slider"></span></span></label>
        </div>
      </details>
      <div class="actions" style="margin-top:14px">
        <button type="submit">保存</button>
        <button type="submit" class="secondary" formaction="/integrations/groups/${encodedSpace}/test" data-feishu-group-test>测试连接</button>
        <button type="submit" class="danger" formaction="/integrations/groups/${encodedSpace}/disconnect" onclick="return confirm('断开该群？已有知识和任务会保留。')">断开</button>
      </div>
    </form>
  </article>`;
}
