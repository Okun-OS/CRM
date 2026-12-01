"use client";

import * as React from "react";
import Link from "next/link";
import { AlertTriangle, FlaskConical, PauseCircle, PlayCircle, Save, Undo2 } from "lucide-react";
import { api, ApiError } from "@/lib/api-client";
import type { SetterDefinition } from "@/lib/setter/definition";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import type { CalendarOption, DraftApi, Member, SetterOverview, SetterTemplate } from "./types";
import { ConversationsTab } from "./conversations-tab";
import { SimulationTab } from "./simulation-tab";
import { FlowsTab } from "./flows-tab";
import { KnowledgeTab } from "./knowledge-tab";
import { SettingsTab } from "./settings-tab";

export const SETTER_TABS = [
  { key: "conversations", label: "Gespräche" },
  { key: "simulation", label: "Simulation & Training" },
  { key: "flows", label: "Abläufe & Automatisierung" },
  { key: "knowledge", label: "Wissen & Inhalte" },
  { key: "settings", label: "Einstellungen" },
] as const;
export type SetterTab = (typeof SETTER_TABS)[number]["key"];

const STATUS: Record<string, { label: string; tone: "success" | "warning" | "neutral" }> = {
  ACTIVE: { label: "Aktiv", tone: "success" },
  PAUSED: { label: "Pausiert", tone: "warning" },
  DRAFT: { label: "Nicht aktiv", tone: "neutral" },
};

export function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : "Es ist ein unerwarteter Fehler aufgetreten.";
}

export function SetterView(props: {
  initialTab: SetterTab;
  initialOverview: SetterOverview;
  initialTemplates: SetterTemplate[];
  calendars: CalendarOption[];
  members: Member[];
  canSend: boolean;
  currentUserId: string;
}) {
  const toast = useToast();
  const [tab, setTab] = React.useState<SetterTab>(props.initialTab);
  const [overview, setOverview] = React.useState(props.initialOverview);
  const [draft, setDraft] = React.useState<SetterDefinition>(() => structuredClone(props.initialOverview.draft));
  const [templates, setTemplates] = React.useState(props.initialTemplates);
  const [saving, setSaving] = React.useState(false);
  const [switching, setSwitching] = React.useState(false);
  const canManage = overview.canManage;
  const dirty = React.useMemo(() => JSON.stringify(draft) !== JSON.stringify(overview.draft), [draft, overview.draft]);

  const applyOverview = React.useCallback((next: SetterOverview, keepDraft = false) => {
    setOverview(next);
    if (!keepDraft) setDraft(structuredClone(next.draft));
  }, []);

  const reloadOverview = React.useCallback(async () => {
    try {
      const next = await api.get<SetterOverview>("/api/v1/setter");
      applyOverview(next, dirty);
    } catch {
      // Anzeige bleibt; der nächste Klick lädt erneut.
    }
  }, [applyOverview, dirty]);

  const reloadTemplates = React.useCallback(async () => {
    try {
      setTemplates(await api.get<SetterTemplate[]>("/api/v1/setter/templates"));
    } catch {
      // ignorieren
    }
    void reloadOverview();
  }, [reloadOverview]);

  const update = React.useCallback((change: (draft: SetterDefinition) => void) => {
    setDraft((previous) => {
      const next = structuredClone(previous);
      change(next);
      return next;
    });
  }, []);

  const saveDraft = React.useCallback(async (): Promise<boolean> => {
    setSaving(true);
    try {
      const next = await api.put<SetterOverview>("/api/v1/setter/draft", { definition: draft, expectedRevision: overview.revision });
      applyOverview(next);
      toast.success("Entwurf gespeichert", "Die Änderungen wirken erst nach der Freigabe.");
      return true;
    } catch (error) {
      toast.error("Entwurf nicht gespeichert", errorText(error));
      return false;
    } finally {
      setSaving(false);
    }
  }, [draft, overview.revision, applyOverview, toast]);

  const run = React.useCallback(
    async (path: string, success: string, body?: unknown) => {
      setSwitching(true);
      try {
        applyOverview(await api.post<SetterOverview>(path, body), dirty);
        toast.success(success);
        return true;
      } catch (error) {
        toast.error("Nicht möglich", errorText(error));
        return false;
      } finally {
        setSwitching(false);
      }
    },
    [applyOverview, dirty, toast],
  );

  const changeTab = (key: string) => {
    setTab(key as SetterTab);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", key);
    window.history.replaceState(null, "", url.toString());
  };

  const draftApi: DraftApi = { draft, update, canManage };
  const status = STATUS[overview.status] ?? STATUS.DRAFT;
  const sandbox = !overview.connection || overview.connection.mode === "SANDBOX";

  return (
    <div className="space-y-4 pb-20">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-ink-200/80 bg-white px-4 py-3 shadow-card">
        <Badge tone={status.tone} dot>
          {status.label}
        </Badge>
        <span className="text-sm text-ink-600">
          {overview.publishedVersionNo ? `Freigegeben: Version ${overview.publishedVersionNo}` : "Noch keine Version freigegeben"}
          {overview.unpublishedChanges && overview.publishedVersionNo ? " · Entwurf mit nicht freigegebenen Änderungen" : ""}
        </span>
        <span className="text-sm text-ink-500">
          {overview.connection
            ? overview.connection.mode === "SANDBOX"
              ? "Verbindung: Testverbindung"
              : `Verbindung: ${overview.connection.displayPhoneNumber ?? overview.connection.label ?? "WhatsApp Business"}`
            : "Keine WhatsApp-Verbindung"}
        </span>
        {canManage ? (
          <div className="ml-auto flex gap-2">
            {overview.status === "ACTIVE" ? (
              <Button size="sm" icon={<PauseCircle className="h-4 w-4" />} loading={switching} onClick={() => void run("/api/v1/setter/pause", "Setter pausiert – geplante KI-Nachrichten wurden storniert.")}>
                Pausieren
              </Button>
            ) : (
              <Button size="sm" variant="primary" icon={<PlayCircle className="h-4 w-4" />} loading={switching} disabled={!overview.publishedVersionNo} onClick={() => void run("/api/v1/setter/activate", "Setter aktiviert")}>
                Aktivieren
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {overview.globalStop ? (
        <div className="flex items-start gap-2 rounded-lg border border-danger-500/30 bg-danger-50 px-4 py-3 text-sm text-danger-700">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          Der Not-Aus des Betreibers ist aktiv: Es werden keine WhatsApp-Nachrichten gesendet.
        </div>
      ) : null}
      {sandbox ? (
        <div className="flex items-start gap-2 rounded-lg border border-warning-500/30 bg-warning-50 px-4 py-3 text-sm text-warning-800">
          <FlaskConical className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>Testmodus:</strong> {overview.connection ? "Es ist nur die Testverbindung aktiv." : "Es ist noch keine WhatsApp-Nummer verbunden."} Nachrichten werden nicht zugestellt und sind überall als
            Test gekennzeichnet.{" "}
            {canManage ? (
              <Link href="/settings/integrations/whatsapp" className="font-medium underline">
                WhatsApp verbinden
              </Link>
            ) : null}
          </span>
        </div>
      ) : null}

      <Tabs tabs={SETTER_TABS.map((entry) => ({ key: entry.key, label: entry.label }))} active={tab} onChange={changeTab} />

      {tab === "conversations" ? (
        <ConversationsTab overview={overview} members={props.members} canSend={props.canSend} canManage={canManage} currentUserId={props.currentUserId} onReadinessAction={changeTab} />
      ) : null}
      {tab === "simulation" ? <SimulationTab overview={overview} draftApi={draftApi} onDraftChanged={(next) => applyOverview(next)} dirty={dirty} /> : null}
      {tab === "flows" ? <FlowsTab draftApi={draftApi} templates={templates} onTemplatesChanged={reloadTemplates} /> : null}
      {tab === "knowledge" ? <KnowledgeTab draftApi={draftApi} /> : null}
      {tab === "settings" ? (
        <SettingsTab
          draftApi={draftApi}
          overview={overview}
          templates={templates}
          calendars={props.calendars}
          members={props.members}
          dirty={dirty}
          busy={switching || saving}
          onSave={saveDraft}
          onPublish={async () => {
            if (dirty && !(await saveDraft())) return;
            await run("/api/v1/setter/publish", "Version freigegeben");
          }}
          onRestore={(versionNo) => void run("/api/v1/setter/restore", `Version ${versionNo} in den Entwurf geladen`, { versionNo })}
        />
      ) : null}

      {dirty && canManage ? (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-ink-200 bg-white/95 px-4 py-3 shadow-[0_-4px_12px_rgba(0,0,0,0.04)] backdrop-blur">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3">
            <span className="text-sm text-ink-700">Ungespeicherte Änderungen am Entwurf — sie wirken erst nach der Freigabe.</span>
            <div className="ml-auto flex gap-2">
              <Button size="sm" variant="ghost" icon={<Undo2 className="h-4 w-4" />} onClick={() => setDraft(structuredClone(overview.draft))} disabled={saving}>
                Verwerfen
              </Button>
              <Button size="sm" variant="primary" icon={<Save className="h-4 w-4" />} loading={saving} onClick={() => void saveDraft()}>
                Entwurf speichern
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
