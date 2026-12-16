import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { api } from "./api";
import type { Receipt } from "./types";
import { serviceTierLabel } from "./service-tier";
import "./model-selector.css";

type Option = { value: string; label: string };
type Model = {
  model: string;
  displayName: string;
  isDefault: boolean;
  effortOptions: Option[];
  defaultEffort: string | null;
  serviceTiers: { id: string; name: string; description?: string }[];
};
export type ModelSettings = {
  models: Model[];
  current: {
    model: string | null;
    reasoningEffort: string | null;
    serviceTier: string;
  };
  expectedTurnId: string | null;
  active: boolean;
  editable: boolean;
};
const effortLabels: Record<string, string> = {
  none: "关闭",
  minimal: "极轻",
  low: "轻度",
  medium: "标准",
  high: "深入",
  xhigh: "增强",
  persistent: "持续",
  max: "极深",
  ultra: "极致",
};
const standardTier = { id: "default", name: "标准", description: "默认速度" };

export function ModelSelector({
  tid,
  initialSettings,
  cwd,
  onDraftChange,
  onPendingChange,
  model,
  reasoningEffort,
  serviceTier,
  disabled,
  busy,
  run,
  inspectReceipts,
}: {
  tid?: string;
  initialSettings?: Promise<ModelSettings>;
  cwd?: string;
  onDraftChange?: (value: ModelSettings["current"]) => void;
  onPendingChange?: (value: boolean) => void;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  disabled: boolean;
  busy: boolean;
  run: (
    action: string,
    body: Record<string, unknown>,
  ) => Promise<Receipt | null>;
  inspectReceipts: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"reasoning" | "model">("reasoning");
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const [awaitingSync, setAwaitingSync] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [more, setMore] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const previousPanelHeight = useRef<number | null>(null);
  const panelMotion = useRef<Animation | null>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const draftEffort = useRef<string | null>(null);
  const sequence = useRef(0);
  const id = useId();
  const readInFlight = useRef(false);
  const confirmed = useRef<ModelSettings["current"] | null>(null);
  const loadContext = useRef("");
  const draftChoice = useRef<ModelSettings["current"] | null>(null);
  const draftChanged = useRef(onDraftChange);
  useEffect(() => {
    draftChanged.current = onDraftChange;
  }, [onDraftChange]);
  useEffect(() => {
    draftChoice.current = null;
  }, [cwd]);
  useEffect(() => {
    const context = JSON.stringify([tid, cwd, disabled, retry]);
    const known = confirmed.current;
    const unchanged = context === loadContext.current;
    loadContext.current = context;
    if (
      disabled ||
      pending.current ||
      (awaitingSync && unchanged) ||
      (!tid && !cwd)
    )
      return;
    // A settings receipt already confirms these values; avoid a second read
    // disabling the slider between consecutive keyboard adjustments.
    if (
      tid &&
      unchanged &&
      !readInFlight.current &&
      known &&
      (!model || model === known.model) &&
      (!reasoningEffort || reasoningEffort === known.reasoningEffort) &&
      (!serviceTier || serviceTier === known.serviceTier)
    )
      return;
    const controller = new AbortController();
    const request = ++sequence.current;
    const load = async () => {
      readInFlight.current = true;
      setLoading(true);
      try {
        const result =
          tid && initialSettings && !known && retry === 0
            ? await initialSettings
            : await api<ModelSettings>(
                tid
                  ? `/threads/${encodeURIComponent(tid)}/model-settings`
                  : `/model-settings?cwd=${encodeURIComponent(cwd!)}`,
                { signal: controller.signal },
              );
        if (
          !controller.signal.aborted &&
          request === sequence.current &&
          !pending.current
        ) {
          if (!tid && draftChoice.current) result.current = draftChoice.current;
          confirmed.current = result.current;
          setSettings(result);
          if (!tid) draftChanged.current?.(result.current);
          setAwaitingSync(false);
          setError("");
          setPreview(null);
          draftEffort.current = null;
          setNotice("");
        }
      } catch (e) {
        if (!controller.signal.aborted && request === sequence.current)
          setError(String(e));
      } finally {
        if (!controller.signal.aborted && request === sequence.current) {
          readInFlight.current = false;
          setLoading(false);
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [
    tid,
    cwd,
    model,
    reasoningEffort,
    serviceTier,
    disabled,
    retry,
    awaitingSync,
    initialSettings,
  ]);
  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpen(false);
      setPreview(null);
      draftEffort.current = null;
    };
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        (returnFocus.current || trigger.current)?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  useLayoutEffect(() => {
    const element = panel.current;
    const from = previousPanelHeight.current;
    previousPanelHeight.current = null;
    panelMotion.current?.cancel();
    panelMotion.current = null;
    if (!element || from === null) return;
    element.scrollTop = 0;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const to = element.getBoundingClientRect().height;
    if (Math.abs(from - to) < 1) return;
    panelMotion.current = element.animate(
      [{ height: `${from}px` }, { height: `${to}px` }],
      { duration: 200, easing: "cubic-bezier(0.2, 0.75, 0.25, 1)" },
    );
  }, [open, view, more]);
  const current = settings?.current;
  const selected = settings?.models.find((m) => m.model === current?.model);
  const modelLabel =
    selected?.displayName || current?.model || model || "选择模型";
  const supported = selected?.effortOptions || [];
  const grouped = supported.some((o) => o.value === "persistent");
  const extra = grouped
    ? supported.filter((o) => o.value === "max" || o.value === "ultra")
    : [];
  const options = supported.filter((o) => !extra.includes(o));
  const effort = preview ?? current?.reasoningEffort ?? reasoningEffort ?? "";
  const advanced = extra.some((o) => o.value === effort);
  const effortLabel =
    effortLabels[effort] ||
    options.find((o) => o.value === effort)?.label ||
    effort ||
    "选择强度";
  const index = options.findIndex((o) => o.value === effort);
  const effortFraction = Math.max(0, index) / Math.max(1, options.length - 1);
  const currentTier = current?.serviceTier ?? serviceTier ?? "default";
  const tiers =
    selected?.serviceTiers.filter((tier) => tier.id !== "default") ?? [];
  const fastTier = tiers.find(({ id }) => id === "priority" || id === "fast");
  const ultraTier = tiers.find(({ id }) => id === "ultrafast");
  const nextTier =
    currentTier === "default"
      ? (fastTier ?? ultraTier)
      : (currentTier === "priority" || currentTier === "fast") && ultraTier
        ? ultraTier
        : tiers.length
          ? standardTier
          : undefined;
  const speedLabel = serviceTierLabel(
    currentTier,
    tiers.find(({ id }) => id === currentTier)?.name,
  );
  const locked =
    disabled ||
    busy ||
    saving ||
    loading ||
    awaitingSync ||
    !!error ||
    !settings ||
    !settings.editable;
  useEffect(() => {
    onPendingChange?.(
      (loading && !settings) ||
        saving ||
        awaitingSync ||
        (!settings && !!error) ||
        !settings,
    );
  }, [loading, saving, awaitingSync, error, settings, onPendingChange]);
  const updating = !disabled && (loading || saving);
  const fastReason = disabled
    ? "连接或任务状态暂不允许修改设置。"
    : saving || busy
      ? "正在提交操作，请等待确认。"
      : awaitingSync
        ? "设置已提交，结果待确认；请重新读取，勿重复提交。"
        : loading
          ? "正在读取设置…"
          : error
            ? "设置读取或保存失败，请重新读取核对。"
            : !settings
              ? "尚未读取模型设置。"
              : !settings.editable
                ? "当前任务不接受直接修改设置。"
                : !selected
                  ? "当前模型不在可用目录中，请选择模型。"
                  : !nextTier
                    ? "当前模型仅提供标准速度。"
                    : "";
  function switchView(next: typeof view) {
    if (view === next) return;
    // Start from the visible height if the direction changes mid-transition.
    previousPanelHeight.current =
      panel.current?.getBoundingClientRect().height ?? null;
    setView(next);
  }
  function focusModelView() {
    switchView("model");
    requestAnimationFrame(() => {
      const selectedOption = root.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      );
      if (selectedOption) selectedOption.focus();
      else back.current?.focus();
    });
  }
  function focusReasoningView() {
    switchView("reasoning");
    requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLButtonElement>(".reasoning-model")
        ?.focus(),
    );
  }
  async function choose(
    command: "model" | "reasoning" | "fast",
    value: string,
  ) {
    if (locked || pending.current || !settings) return;
    const old =
      command === "model"
        ? current?.model
        : command === "reasoning"
          ? current?.reasoningEffort
          : current?.serviceTier;
    if (command === "model") setMore(false);
    if (old === value) {
      draftEffort.current = null;
      setPreview(null);
      return;
    }
    if (!tid) {
      const next = { ...settings.current };
      if (command === "model") {
        const target = settings.models.find((m) => m.model === value)!;
        next.model = value;
        if (!target.effortOptions.some((o) => o.value === next.reasoningEffort))
          next.reasoningEffort = target.defaultEffort;
        if (!target.serviceTiers.some((t) => t.id === next.serviceTier))
          next.serviceTier = "default";
      } else if (command === "reasoning") next.reasoningEffort = value;
      else next.serviceTier = value;
      draftChoice.current = next;
      setSettings({ ...settings, current: next });
      draftChanged.current?.(next);
      setPreview(null);
      if (command === "model") focusReasoningView();
      return;
    }
    pending.current = true;
    ++sequence.current;
    setLoading(false);
    setSaving(true);
    setPendingModel(command === "model" ? value : null);
    setError("");
    setNotice("");
    try {
      const receipt = await run("command", {
        threadId: tid,
        command,
        args: { value },
        expectedTurnId: settings.expectedTurnId,
        expectedModel: current?.model,
      });
      if (!receipt) throw new Error("操作未确认，请查看操作回执。");
      if (receipt.result?.modelSettings) {
        const result = receipt.result.modelSettings as ModelSettings;
        confirmed.current = result.current;
        setSettings(result);
      } else {
        setAwaitingSync(true);
        setOpen(true);
        setNotice("设置已提交，等待同步。请重新读取核对，勿重复提交。");
      }
      if (command === "model") focusReasoningView();
    } catch (e) {
      setError(String(e));
      setOpen(true);
    } finally {
      pending.current = false;
      setSaving(false);
      setPendingModel(null);
      setPreview(null);
      draftEffort.current = null;
    }
  }
  useEffect(() => {
    const scope = root.current?.closest(".task-composer");
    if (!scope) return;
    const keydown = (event: Event) => {
      const e = event as KeyboardEvent;
      if (
        !e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.isComposing ||
        e.repeat ||
        !["Comma", "Period"].includes(e.code)
      )
        return;
      e.preventDefault();
      if (locked || index < 0) return;
      const next = index + (e.code === "Comma" ? -1 : 1);
      if (next >= 0 && next < options.length)
        void choose("reasoning", options[next].value);
    };
    scope.addEventListener("keydown", keydown);
    return () => scope.removeEventListener("keydown", keydown);
  });
  function commit() {
    const value = draftEffort.current;
    draftEffort.current = null;
    if (value !== null) void choose("reasoning", value);
  }
  return (
    <div
      className="model-selector"
      ref={root}
      onBlur={(e) => {
        if (!pending.current && !e.currentTarget.contains(e.relatedTarget)) {
          setOpen(false);
          setPreview(null);
          draftEffort.current = null;
        }
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
          setPreview(null);
          draftEffort.current = null;
          (returnFocus.current || trigger.current)?.focus();
        }
        if (
          open &&
          view !== "reasoning" &&
          ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)
        ) {
          e.preventDefault();
          const items = [
            ...(root.current?.querySelectorAll<HTMLButtonElement>(
              '[role="menuitemradio"]:not(:disabled)',
            ) || []),
          ];
          const at = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? items.length - 1
                : at < 0
                  ? e.key === "ArrowUp"
                    ? items.length - 1
                    : 0
                  : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
                    items.length;
          items[next]?.focus();
        }
      }}
    >
      <div className="model-controls" aria-busy={updating}>
        <button
          type="button"
          className="quiet fast-toggle"
          aria-label={`切换响应速度，当前${speedLabel}`}
          aria-disabled={!!fastReason}
          data-speed={currentTier}
          title={
            nextTier && !fastReason
              ? `响应速度 · ${speedLabel}\n点击切换至${serviceTierLabel(nextTier.id, nextTier.name)}${nextTier.description ? ` · ${nextTier.description}` : ""}`
              : `响应速度 · ${speedLabel}\n${fastReason}`
          }
          onClick={(e) => {
            if (fastReason || !nextTier || pending.current) return;
            returnFocus.current = e.currentTarget;
            setOpen(false);
            setView("reasoning");
            void choose("fast", nextTier.id);
          }}
        >
          <SpeedIcon />
        </button>
        <button
          ref={trigger}
          className="quiet model-trigger"
          type="button"
          disabled={disabled || busy || saving}
          aria-label={`选择模型与推理强度，当前${modelLabel}，${effortLabel}`}
          title={`${modelLabel} · ${effortLabel}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-busy={updating}
          onClick={() => {
            returnFocus.current = trigger.current;
            setMore(advanced);
            setOpen(!open);
            setView("reasoning");
          }}
        >
          <span className="model-name" key={modelLabel}>
            {modelLabel}
          </span>
          <span className="model-effort">
            {options.length === 0 && settings && selected ? "" : effortLabel}
          </span>
          <span className="model-indicator" aria-hidden="true">
            <img src="/figma/model-chevron.svg" alt="" />
            <ModelSpinner />
          </span>
        </button>
      </div>
      {updating && (
        <span className="sr-only" role="status">
          {saving ? "正在保存模型设置…" : "正在读取模型设置…"}
        </span>
      )}
      {open && (
        <div
          className={`model-menu ${view === "reasoning" ? "reasoning-menu" : "model-list"}`}
          ref={panel}
          id={id}
          role="dialog"
          aria-label="模型与推理强度"
          aria-busy={loading || saving}
        >
          {view === "reasoning" ? (
            <div className="model-menu-view" key="reasoning">
              <div className="reasoning-header">
                <button
                  className="reasoning-model"
                  type="button"
                  aria-label="选择模型"
                  disabled={saving}
                  onClick={focusModelView}
                >
                  <span>
                    {options.length || !selected ? effortLabel : "选择模型"} ›
                  </span>
                  <small>{modelLabel}</small>
                </button>
              </div>
              {options.length > 0 && (
                <div
                  className="reasoning-slider"
                  data-idle={index < 0}
                  style={
                    { "--effort-fraction": effortFraction } as CSSProperties
                  }
                >
                  <div className="effort-progress" aria-hidden="true" />
                  <div className="effort-stops" aria-hidden="true">
                    {options.map((o) => (
                      <span
                        key={o.value}
                        title={effortLabels[o.value] || o.label}
                      >
                        <img src="/figma/effort-stop.svg" alt="" />
                      </span>
                    ))}
                  </div>
                  {index < 0 ? (
                    <div className="effort-choices">
                      {options.map((o) => (
                        <button
                          key={o.value}
                          type="button"
                          disabled={locked}
                          title={o.label}
                          onClick={() => void choose("reasoning", o.value)}
                        >
                          {effortLabels[o.value] || o.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <input
                      type="range"
                      aria-label="推理强度"
                      aria-valuetext={effortLabel}
                      min={0}
                      max={Math.max(0, options.length - 1)}
                      step={1}
                      value={Math.max(0, index)}
                      disabled={locked || options.length < 2}
                      onChange={(e) => {
                        const value = options[Number(e.target.value)].value;
                        draftEffort.current = value;
                        setPreview(value);
                      }}
                      onPointerUp={commit}
                      onKeyUp={(e) => {
                        if (
                          [
                            "ArrowRight",
                            "ArrowLeft",
                            "ArrowUp",
                            "ArrowDown",
                            "Home",
                            "End",
                            "PageUp",
                            "PageDown",
                          ].includes(e.key)
                        )
                          commit();
                      }}
                      onBlur={commit}
                      onPointerCancel={() => {
                        draftEffort.current = null;
                        setPreview(null);
                      }}
                    />
                  )}
                </div>
              )}
              {effort === "persistent" && (
                <small className="reasoning-hint">持续推进长时间任务</small>
              )}
              {!!extra.length && (
                <>
                  <button
                    className="more-effort"
                    type="button"
                    aria-expanded={more}
                    onClick={() => {
                      previousPanelHeight.current =
                        panel.current?.getBoundingClientRect().height ?? null;
                      setMore(!more);
                    }}
                  >
                    更多强度 <span aria-hidden="true">{more ? "⌃" : "⌄"}</span>
                  </button>
                  {more && (
                    <div className="extra-effort">
                      {extra.map((o) => (
                        <button
                          type="button"
                          key={o.value}
                          disabled={locked}
                          aria-pressed={o.value === effort}
                          onClick={() => void choose("reasoning", o.value)}
                        >
                          {o.value === "max" ? "Max" : "Ultra"} ·{" "}
                          {effortLabels[o.value]}
                        </button>
                      ))}
                      <small className="reasoning-hint">更快消耗用量额度</small>
                    </div>
                  )}
                </>
              )}
              {!loading && selected && options.length === 0 && (
                <p>此模型不支持调整推理强度。</p>
              )}
              {!loading &&
                selected &&
                options.length > 0 &&
                index < 0 &&
                !advanced && <p>当前强度不可用，请选择其他档位。</p>}
              {!loading && !selected && settings && (
                <p>当前模型不在可用目录中，请选择模型。</p>
              )}
              {!disabled &&
                !loading &&
                !saving &&
                !error &&
                !notice &&
                fastReason && <p role="status">{fastReason}</p>}
            </div>
          ) : (
            <div className="model-menu-view" key="model">
              <div className="model-list-heading">
                <button
                  ref={back}
                  type="button"
                  aria-label="返回强度设置"
                  onClick={focusReasoningView}
                >
                  ‹
                </button>
                <small className="model-list-title">选择模型</small>
              </div>
              <div role="menu" aria-label="选择模型">
                {settings?.models.map((m) => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={current?.model === m.model}
                    key={m.model}
                    disabled={locked}
                    onClick={() => {
                      if (current?.model === m.model) focusReasoningView();
                      else void choose("model", m.model);
                    }}
                  >
                    <span>
                      {m.displayName}
                      {m.isDefault && <small>默认模型</small>}
                    </span>
                    <span aria-hidden="true">
                      {pendingModel === m.model ? (
                        <ModelSpinner />
                      ) : current?.model === m.model ? (
                        "✓"
                      ) : (
                        ""
                      )}
                    </span>
                  </button>
                ))}
              </div>
              {!loading && settings?.models.length === 0 && (
                <p>暂无可用模型。</p>
              )}
            </div>
          )}
          {disabled && <p role="status">连接或任务状态暂不允许修改设置。</p>}
          {!saving && notice && <p role="status">{notice}</p>}
          {error && <p role="alert">{error}</p>}
          {error && busy && (
            <button
              type="button"
              className="settings-retry"
              onClick={inspectReceipts}
            >
              核查操作回执
            </button>
          )}
          {(error || notice.includes("等待同步")) && (
            <button
              type="button"
              className="settings-retry"
              disabled={disabled || saving || busy}
              onClick={() => {
                setError("");
                setRetry((n) => n + 1);
              }}
            >
              重新读取
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SpeedIcon() {
  const lightning = "m12 2.5-7 9h5l-1 6 8-9h-6z";
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 22 20"
      fill="currentColor"
      stroke="currentColor"
      strokeLinejoin="round"
    >
      <path className="speed-bolt-rear" d={lightning} fill="none" />
      <path className="speed-bolt-front" d={lightning} />
    </svg>
  );
}

function ModelSpinner() {
  return (
    <span className="model-spinner" aria-hidden="true">
      <img
        className="model-spinner-light"
        src="/figma/model-spinner.svg"
        alt=""
      />
      <img
        className="model-spinner-dark"
        src="/figma/model-spinner-dark.svg"
        alt=""
      />
    </span>
  );
}
