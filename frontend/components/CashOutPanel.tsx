"use client";

import React, { useState } from "react";
import { useLocale } from "@/lib/i18n/provider";

export interface CashOutAnchor {
  homeDomain: string;
  displayName: string;
  /** Anchor fee percent as a decimal string (e.g. "0.01" for 1%). */
  feePercent?: string;
}

export interface CashOutPanelProps {
  streamId: string;
  availableAmount: string;
  assetCode?: string;
  anchors?: CashOutAnchor[];
  /** Fee percent (decimal) above which a warning is shown. Default 0.05 (5%). */
  feeWarningThreshold?: number;
  onCashOut?: (anchorHomeDomain: string, amount: string) => Promise<void> | void;
}

const FEE_WARNING_DEFAULT = 0.05;

function toNumber(value: string | undefined): number {
  if (!value) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(value);
      }
    } catch {
      // ignore
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <button type="button" onClick={() => void handleCopy()} aria-label={`${label}: ${value}`}>
      {copied ? t("cashout.ref.copied") : t("cashout.ref.copy")}
    </button>
  );
}

export default function CashOutPanel({
  streamId,
  availableAmount,
  assetCode,
  anchors = [],
  feeWarningThreshold = FEE_WARNING_DEFAULT,
  onCashOut,
}: CashOutPanelProps) {
  const { t } = useLocale();
  const [amount, setAmount] = useState(availableAmount);
  const [selectedAnchor, setSelectedAnchor] = useState<string>(anchors[0]?.homeDomain ?? "");
  const [status, setStatus] = useState<"idle" | "processing" | "done">("idle");
  const [step, setStep] = useState(0);
  const [quoteRef, setQuoteRef] = useState<string>("");
  const [txRef, setTxRef] = useState<string>("");
  const [error, setError] = useState<string>("");

  const selected = anchors.find((a) => a.homeDomain === selectedAnchor);
  const feePercent = toNumber(selected?.feePercent);
  const showFeeWarning = selected !== undefined && feePercent > feeWarningThreshold;

  const headingId = `cashout-heading-${streamId}`;

  async function handleStart() {
    if (!selectedAnchor) return;
    setError("");
    setStatus("processing");
    setStep(0);
    try {
      setStep(1); // initiated
      // KYC handoff happens at the anchor; we only advance the timeline.
      setStep(2); // kyc -> quoted (quote arrives)
      const generatedQuote = `quote-${streamId}-${Date.now()}`;
      setQuoteRef(generatedQuote);
      if (onCashOut) {
        await onCashOut(selectedAnchor, amount || availableAmount);
      }
      setStep(3); // quoted -> completed
      setTxRef(`tx-${streamId}-${Date.now()}`);
      setStatus("done");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(t("cashout.error", { reason: msg }));
      setStatus("idle");
      setStep(0);
    }
  }

  const timelineLabels = [
    t("cashout.timeline.initiated"),
    t("cashout.timeline.kyc"),
    t("cashout.timeline.quoted"),
    t("cashout.timeline.completed"),
  ];

  return (
    <section className="card" aria-labelledby={headingId}>
      <h2 id={headingId}>{t("cashout.title")}</h2>
      <p className="muted">{t("cashout.subtitle")}</p>

      <div className="row" style={{ marginTop: 12 }}>
        <div style={{ flex: 1 }}>
          <label htmlFor={`cashout-amount-${streamId}`}>{t("cashout.amountLabel")}</label>
          <input
            id={`cashout-amount-${streamId}`}
            type="text"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-describedby={`cashout-amount-hint-${streamId}`}
          />
          <span id={`cashout-amount-hint-${streamId}`} className="sr-only">
            {t("cashout.amountHint")}
          </span>
        </div>
        <div style={{ flex: 1 }}>
          <label htmlFor={`cashout-anchor-${streamId}`}>{t("cashout.anchorLabel")}</label>
          <select
            id={`cashout-anchor-${streamId}`}
            value={selectedAnchor}
            onChange={(e) => setSelectedAnchor(e.target.value)}
            disabled={anchors.length === 0}
          >
            {anchors.length === 0 && (
              <option value="">{t("cashout.noAnchors")}</option>
            )}
            {anchors.map((a) => (
              <option key={a.homeDomain} value={a.homeDomain}>
                {a.displayName}
                {a.feePercent ? ` — ${t("cashout.feeShareLabel")} ${a.feePercent}` : ""}
              </option>
            ))}
          </select>
        </div>
      </div>

      {showFeeWarning && selected && (
        <p className="warn" role="note">
          {t("cashout.feeWarning", {
            percent: (feePercent * 100).toFixed(2),
            threshold: (feeWarningThreshold * 100).toFixed(0),
          })}
        </p>
      )}

      <p className="muted" style={{ marginTop: 8 }}>
        {t("cashout.kycHandoff")}
      </p>

      {status === "idle" && (
        <p role="status" aria-live="polite">
          {t("cashout.status.idle")}
        </p>
      )}
      {status === "done" && (
        <p className="ok" role="status" aria-live="polite">
          {t("cashout.status.done")}
        </p>
      )}
      {error && (
        <p className="err" role="alert" aria-live="assertive">
          {error}
        </p>
      )}

      <div style={{ marginTop: 12 }}>
        <button
          type="button"
          onClick={() => void handleStart()}
          disabled={status === "processing" || anchors.length === 0 || !selectedAnchor}
          aria-describedby={`cashout-start-hint-${streamId}`}
        >
          {status === "processing" ? t("cashout.starting") : t("cashout.start")}
        </button>
        <span id={`cashout-start-hint-${streamId}`} className="sr-only">
          {assetCode ? `${availableAmount} ${assetCode}` : availableAmount}
        </span>
      </div>

      <section style={{ marginTop: 16 }} aria-labelledby={`cashout-timeline-${streamId}`}>
        <h3 id={`cashout-timeline-${streamId}`}>{t("cashout.timeline.title")}</h3>
        <ol>
          {timelineLabels.map((label, idx) => {
            const done = idx < step;
            const current = idx === step && status === "processing";
            return (
              <li key={label} aria-current={current ? "step" : undefined}>
                <span aria-hidden="true">{done ? "✓" : current ? "●" : "○"}</span>
                {label}
              </li>
            );
          })}
        </ol>
        {quoteRef && (
          <p>
            <span>{t("cashout.ref.label")}: </span>
            <code>{quoteRef}</code>
            <CopyButton label={t("cashout.ref.label")} value={quoteRef} />
          </p>
        )}
        {txRef && (
          <p>
            <span>{t("cashout.ref.label")}: </span>
            <code>{txRef}</code>
            <CopyButton label={t("cashout.ref.label")} value={txRef} />
          </p>
        )}
      </section>
    </section>
  );
}
