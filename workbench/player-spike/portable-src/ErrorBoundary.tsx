"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";
import { APP_NAME } from "../site/app/appBrand";

export type ErrorBoundaryProps = {
  children: ReactNode;
  onReset?: () => void;
  resetLabel?: string;
  title?: string;
};

type ErrorBoundaryState = {
  error: Error | null;
};

/**
 * Catch render and lifecycle failures inside React instead of letting `#root`
 * clear out and trigger `index.html`'s offline fallback screen.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("CueScore UI error:", error, info);
  }

  private handleReload = (): void => {
    if (typeof window !== "undefined" && window.location) {
      window.location.reload();
    }
  };

  private handleReset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const message = error.message?.trim() || "未知錯誤";

    return (
      <section
        className="error-boundary-card"
        role="alert"
        style={{
          maxWidth: "560px",
          margin: "48px auto",
          padding: "24px",
          borderRadius: "18px",
          border: "1px solid var(--dark-error-border, #efc1b7)",
          background: "var(--paper, #fffefb)",
          color: "var(--ink, #18343d)",
          boxShadow: "0 16px 40px rgba(38, 59, 54, .12)",
          display: "grid",
          gap: "14px",
        }}
      >
        <div style={{ display: "grid", gap: "6px" }}>
          <span className="eyebrow">{APP_NAME}</span>
          <h2 style={{ margin: 0, fontSize: "22px" }}>{this.props.title ?? "畫面發生錯誤"}</h2>
          <p style={{ margin: 0, color: "var(--muted, #6d7e82)", lineHeight: 1.6 }}>
            介面遇到未預期的問題，但曲庫與樂譜檔案並未受損。可先重新整理，或返回曲庫再試一次。
          </p>
        </div>
        <p
          className="notice error"
          style={{
            margin: 0,
            wordBreak: "break-word",
          }}
        >
          {message}
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
          <button type="button" className="primary-button" onClick={this.handleReload}>
            重新整理
          </button>
          {this.props.onReset && (
            <button type="button" className="quiet-button" onClick={this.handleReset}>
              {this.props.resetLabel ?? "返回曲庫"}
            </button>
          )}
        </div>
      </section>
    );
  }
}
