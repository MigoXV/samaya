import { useEffect, useState } from "react";
import { api } from "./api";
import { ThemeSelect } from "./ThemeSelect";
import { NotificationSettings } from "./task-notifications";
import type { Status } from "./types";
import "./usage.css";

export default function SettingsView({
  logout,
  usage,
  back,
  browserTitle,
  onBrowserTitle,
}: {
  logout: () => void;
  usage: () => void;
  back: () => void;
  browserTitle: string;
  onBrowserTitle: (title: string) => void;
}) {
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleFeedback, setTitleFeedback] = useState<{
    text: string;
    error?: boolean;
  }>();
  async function saveBrowserTitle() {
    if (savingTitle) return;
    setSavingTitle(true);
    setTitleFeedback(undefined);
    try {
      const result = await api<{ browserTitle: string }>(
        "/settings/browser-title",
        {
          method: "PUT",
          body: JSON.stringify({ browserTitle: titleDraft ?? browserTitle }),
        },
      );
      onBrowserTitle(result.browserTitle);
      setTitleDraft(null);
      setTitleFeedback({ text: "浏览器标题已保存" });
    } catch (error) {
      setTitleFeedback({ text: String(error), error: true });
    } finally {
      setSavingTitle(false);
    }
  }
  const [status, setStatus] = useState<Status | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    void api<Status>("/status")
      .then(setStatus)
      .catch((e) => setError(String(e)));
  }, []);
  return (
    <section className="monitor-page settings-page">
      <header className="settings-heading">
        <h2>设置与连接</h2>
        <button type="button" className="quiet" onClick={back}>
          任务总览
        </button>
      </header>
      <p className="usage-caption">管理界面外观、通知和连接状态</p>
      <section className="settings-section">
        <h3>界面外观</h3>
        <ThemeSelect segmented />
        <form
          className="settings-browser-title"
          onSubmit={(event) => {
            event.preventDefault();
            void saveBrowserTitle();
          }}
        >
          <label htmlFor="browser-title">浏览器标题</label>
          <div>
            <input
              id="browser-title"
              autoComplete="off"
              value={titleDraft ?? browserTitle}
              maxLength={80}
              disabled={savingTitle}
              onChange={(event) => {
                setTitleDraft(event.target.value);
                setTitleFeedback(undefined);
              }}
            />
            <button type="submit" disabled={savingTitle || titleDraft === null}>
              保存
            </button>
          </div>
          <small>所有访问此实例的浏览器共用该标题。留空恢复 Samaya。</small>
          {titleFeedback && (
            <p role={titleFeedback.error ? "alert" : "status"}>
              {titleFeedback.text}
            </p>
          )}
        </form>
      </section>
      <NotificationSettings />
      <section className="settings-section">
        <h3>连接</h3>
        {error && <p role="alert">{error}</p>}
        <p className="usage-caption">
          {status?.connection === "connected"
            ? "已连接 Codex"
            : status?.connection || "正在核对"}
        </p>
        <details className="settings-connection">
          <summary>连接详情与数据边界</summary>
          <dl>
            <dt>SDK</dt>
            <dd>{status?.sdkVersion || "未知"}</dd>
            <dt>实际运行时</dt>
            <dd>{status?.runtime.userAgent || "未获得"}</dd>
            <dt>常用目录</dt>
            <dd>{status?.roots.join("、")}</dd>
          </dl>
          <code>{status?.socket}</code>
          <p>
            Codex 管理会话和执行。Samaya
            只保存操作回执、事件恢复信息与界面偏好。监控汇总保存在内存中；浏览器筛选不改变监控范围。
          </p>
          <p>
            重连无法保证重建此前未收到的授权表单；会保留等待标识，不自动代答。
          </p>
        </details>
      </section>
      <section className="settings-section">
        <h3>使用情况</h3>
        <div className="usage-row">
          <span className="usage-caption">查看账号、Token 活动和剩余额度</span>
          <button className="usage-link" onClick={usage}>
            查看使用情况 →
          </button>
        </div>
      </section>
      <button
        onClick={async () => {
          try {
            await api("/logout", { method: "POST" });
            logout();
          } catch (e) {
            setError(String(e));
          }
        }}
      >
        退出登录
      </button>
    </section>
  );
}
