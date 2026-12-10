import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, Loader2, Share } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "@/api/client";
import { type ChatSession, useChat } from "./chat-provider";

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection copy (e.g. non-HTTPS dev origins).
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function downloadMarkdown(text: string, filename: string) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ChatExportMenu({ session }: { session: ChatSession }) {
  const { t } = useTranslation();
  const { getMessages } = useChat();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const copiedTimer = useRef<number | null>(null);

  const hasContent = getMessages(session.id).length > 0 || Boolean(session.last_message_at);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    return () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  async function handleExport(action: "copy" | "download") {
    if (busy || !hasContent) return;
    setOpen(false);
    setBusy(true);
    setFailed(false);
    try {
      const { text, filename } = await api.exportChatSession(session.id, "markdown");
      if (action === "download") {
        downloadMarkdown(text, filename);
        return;
      }
      const ok = await copyText(text);
      if (ok) {
        setCopied(true);
        if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(false), 2000);
      } else {
        // Clipboard unavailable: fall back to file download so the user still gets the export.
        downloadMarkdown(text, filename);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        disabled={!hasContent || busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={copied ? t("chat.copied") : t("chat.export")}
        title={copied ? t("chat.copied") : t("chat.export")}
        onClick={() => { setFailed(false); setOpen((prev) => !prev); }}
        className="inline-flex items-center gap-1 rounded-md p-1.5 text-fg-muted transition-colors hover:bg-surface-subtle hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30 disabled:pointer-events-none disabled:opacity-40"
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : copied ? (
          <>
            <Check className="h-4 w-4 text-emerald-600" />
            <span className="hidden text-xs font-medium text-emerald-700 sm:inline">{t("chat.copied")}</span>
          </>
        ) : (
          <Share className="h-4 w-4" />
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-50 mt-1 w-52 rounded-lg border border-line bg-surface py-1 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => void handleExport("copy")}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-fg transition-colors hover:bg-surface-subtle"
          >
            <Copy className="h-4 w-4 shrink-0 text-fg-muted" />
            <span>{t("chat.copyTranscript")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void handleExport("download")}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-fg transition-colors hover:bg-surface-subtle"
          >
            <Download className="h-4 w-4 shrink-0 text-fg-muted" />
            <span>{t("chat.downloadMarkdown")}</span>
          </button>
        </div>
      )}

      {failed && (
        <span
          role="alert"
          className="absolute right-0 top-full z-50 mt-1 whitespace-nowrap rounded bg-surface px-2 py-1 text-xs text-rose-700 shadow ring-1 ring-rose-200"
        >
          {t("chat.exportFailed")}
        </span>
      )}
    </div>
  );
}
