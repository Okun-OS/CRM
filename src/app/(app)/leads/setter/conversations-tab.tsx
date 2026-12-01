"use client";

import * as React from "react";
import Link from "next/link";
import { CheckCircle2, Circle, Flame, FlaskConical, Hand, MessageSquarePlus, RotateCcw, Search, Send, XCircle } from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import { SETTER_SOURCES, SOURCE_LABELS } from "@/lib/setter/definition";
import type { SetterFinding } from "@/lib/setter/analytics";
import { SetterFunnelPanel, SetterMetricsPanel, SetterWeaknessesPanel } from "@/components/setter/analytics";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { EmptyState } from "@/components/ui/empty-state";
import { Tabs } from "@/components/ui/misc";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { errorText } from "./client-utils";
import type { ConversationDetail, ConversationList, Member, SetterOverview } from "./types";

const FILTERS = [
  { key: "all", label: "Alle offenen" },
  { key: "ai", label: "KI aktiv" },
  { key: "paused", label: "Übernommen / pausiert" },
  { key: "hot", label: "Hot Leads" },
  { key: "unread", label: "Ungelesen" },
  { key: "mine", label: "Mir zugewiesen" },
  { key: "stopped", label: "Gestoppt" },
  { key: "closed", label: "Geschlossen" },
];

const AI_TONE: Record<string, "success" | "warning" | "danger"> = { ACTIVE: "success", PAUSED: "warning", STOPPED: "danger" };

function useVisibleInterval(callback: () => void, ms: number) {
  const saved = React.useRef(callback);
  React.useEffect(() => {
    saved.current = callback;
  }, [callback]);
  React.useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") saved.current();
    }, ms);
    return () => window.clearInterval(id);
  }, [ms]);
}

export function ConversationsTab({
  overview,
  members,
  canSend,
  canManage,
  currentUserId,
  onReadinessAction,
}: {
  overview: SetterOverview;
  members: Member[];
  canSend: boolean;
  canManage: boolean;
  currentUserId: string;
  onReadinessAction: (tab: string) => void;
}) {
  const [analytics, setAnalytics] = React.useState<"metrics" | "funnel" | "weaknesses">("metrics");
  const doneCount = overview.readiness.filter((item) => item.done).length;
  const onFinding = (finding: SetterFinding) => {
    const type = finding.action?.type;
    onReadinessAction(type === "edit_knowledge" ? "knowledge" : "flows");
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Bereitschaft" description={`${doneCount} von ${overview.readiness.length} Punkten erledigt`} />
        <CardBody>
          <ul className="grid gap-2 sm:grid-cols-2">
            {overview.readiness.map((item) => (
              <li key={item.key} className="flex items-start gap-2 text-sm">
                {item.done ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success-500" /> : <Circle className="mt-0.5 h-4 w-4 shrink-0 text-ink-300" />}
                <span>
                  <span className={cn("font-medium", item.done ? "text-ink-800" : "text-ink-600")}>{item.label}</span>
                  {item.hint ? <span className="block text-xs text-ink-500">{item.hint}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Auswertung" description="Kohorte: Gespräche, deren Erstnachricht im Zeitraum gesendet wurde. Jede Quote mit Zähler und Nenner." />
        <CardBody className="space-y-4">
          <Tabs
            tabs={[
              { key: "metrics", label: "Kennzahlen" },
              { key: "funnel", label: "Phasen-Funnel" },
              { key: "weaknesses", label: "Schwachstellen" },
            ]}
            active={analytics}
            onChange={(key) => setAnalytics(key as typeof analytics)}
          />
          {analytics === "metrics" ? <SetterMetricsPanel /> : null}
          {analytics === "funnel" ? <SetterFunnelPanel /> : null}
          {analytics === "weaknesses" ? <SetterWeaknessesPanel onAction={canManage ? onFinding : undefined} /> : null}
        </CardBody>
      </Card>

      <Inbox overview={overview} members={members} canSend={canSend} canManage={canManage} currentUserId={currentUserId} />
    </div>
  );
}

function Inbox({ overview, members, canSend, canManage, currentUserId }: { overview: SetterOverview; members: Member[]; canSend: boolean; canManage: boolean; currentUserId: string }) {
  const toast = useToast();
  const hydrated = useHydrated();
  const [filter, setFilter] = React.useState("all");
  const [source, setSource] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [list, setList] = React.useState<ConversationList | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<ConversationDetail | null>(null);
  const [newTest, setNewTest] = React.useState(false);
  const sandbox = overview.connection?.mode === "SANDBOX";

  const loadList = React.useCallback(async () => {
    const params = new URLSearchParams({ filter, page: String(page), pageSize: "25" });
    if (search.trim()) params.set("search", search.trim());
    if (source) params.set("source", source);
    try {
      setList(await api.get<ConversationList>(`/api/v1/setter/conversations?${params.toString()}`));
    } catch (error) {
      toast.error("Gespräche nicht geladen", errorText(error));
    }
  }, [filter, page, search, source, toast]);

  const loadDetail = React.useCallback(async (id: string) => {
    try {
      setDetail(await api.get<ConversationDetail>(`/api/v1/setter/conversations/${id}`));
    } catch (error) {
      toast.error("Gespräch nicht geladen", errorText(error));
    }
  }, [toast]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => void loadList(), search ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [loadList, search]);

  React.useEffect(() => {
    if (!selectedId) return setDetail(null);
    void loadDetail(selectedId);
    void api.post(`/api/v1/setter/conversations/${selectedId}/read`).catch(() => undefined);
  }, [selectedId, loadDetail]);

  useVisibleInterval(() => {
    void loadList();
    if (selectedId) void loadDetail(selectedId);
  }, 8_000);

  const refresh = async (id = selectedId) => {
    await loadList();
    if (id) await loadDetail(id);
  };

  const totalPages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;

  return (
    <Card>
      <CardHeader
        title="Gespräche"
        description="Team-Inbox: Übernehmen pausiert die KI sofort – geplante KI-Nachrichten werden storniert, nie nachgesendet."
        action={
          sandbox && canManage ? (
            <Button size="sm" icon={<MessageSquarePlus className="h-4 w-4" />} onClick={() => setNewTest(true)}>
              Testgespräch starten
            </Button>
          ) : undefined
        }
      />
      <div className="grid min-h-[520px] lg:grid-cols-[minmax(260px,340px)_1fr]">
        <div className="border-b border-ink-200/70 lg:border-b-0 lg:border-r">
          <div className="space-y-2 border-b border-ink-200/70 p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-ink-400" />
              <Input className="pl-8" placeholder="Name, Firma, Nummer, Text" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(1); }} aria-label="Status">
                {FILTERS.map((entry) => (
                  <option key={entry.key} value={entry.key}>{entry.label}</option>
                ))}
              </Select>
              <Select value={source} onChange={(event) => { setSource(event.target.value); setPage(1); }} aria-label="Quelle">
                <option value="">Alle Quellen</option>
                {SETTER_SOURCES.map((entry) => (
                  <option key={entry} value={entry}>{SOURCE_LABELS[entry]}</option>
                ))}
              </Select>
            </div>
          </div>
          <ul className="max-h-[560px] divide-y divide-ink-100 overflow-y-auto">
            {list?.items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  className={cn("w-full px-3 py-2.5 text-left transition-colors hover:bg-ink-50", selectedId === item.id && "bg-brand-50/60")}
                >
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-900">{item.name}</span>
                    {item.hot ? <Flame className="h-3.5 w-3.5 text-danger-500" aria-label="Hot Lead" /> : null}
                    {item.unreadCount > 0 ? <span className="rounded-full bg-brand-500 px-1.5 text-2xs font-semibold text-white">{item.unreadCount}</span> : null}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-ink-500">{item.preview ?? "—"}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge tone={AI_TONE[item.aiState] ?? "neutral"}>{item.aiStateLabel}</Badge>
                    {item.score !== null ? <span className="text-2xs text-ink-500">Score {item.score}</span> : null}
                    <span className="ml-auto text-2xs text-ink-400">{hydrated && item.lastMessageAt ? formatDateTime(item.lastMessageAt) : ""}</span>
                  </div>
                </button>
              </li>
            ))}
          </ul>
          {list && list.items.length === 0 ? <EmptyState compact title="Keine Gespräche" description="Hier erscheinen Gespräche, sobald der Setter Leads anschreibt oder Nachrichten eingehen." /> : null}
          {list && totalPages > 1 ? (
            <div className="flex items-center justify-between border-t border-ink-200/70 px-3 py-2 text-xs text-ink-500">
              <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>Zurück</Button>
              Seite {page} von {totalPages}
              <Button size="sm" variant="ghost" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Weiter</Button>
            </div>
          ) : null}
        </div>
        <div className="min-w-0">
          {detail && detail.id === selectedId ? (
            <ConversationPanel detail={detail} members={members} canSend={canSend} canManage={canManage} currentUserId={currentUserId} sandbox={sandbox} onChanged={() => refresh()} />
          ) : (
            <EmptyState title="Kein Gespräch gewählt" description="Links ein Gespräch auswählen." />
          )}
        </div>
      </div>
      <NewTestConversation
        open={newTest}
        onClose={() => setNewTest(false)}
        onCreated={async (conversationId) => {
          setNewTest(false);
          setSelectedId(conversationId);
          await refresh(conversationId);
        }}
      />
    </Card>
  );
}

function ConversationPanel({
  detail,
  members,
  canSend,
  canManage,
  currentUserId,
  sandbox,
  onChanged,
}: {
  detail: ConversationDetail;
  members: Member[];
  canSend: boolean;
  canManage: boolean;
  currentUserId: string;
  sandbox: boolean;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const hydrated = useHydrated();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [text, setText] = React.useState("");
  const [templateId, setTemplateId] = React.useState("");
  const [testText, setTestText] = React.useState("");
  const endRef = React.useRef<HTMLDivElement>(null);
  const stopped = detail.aiState === "STOPPED" || Boolean(detail.optOutAt);
  const closed = detail.status === "CLOSED";

  React.useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [detail.messages.length]);

  const act = async (key: string, path: string, body: unknown, success: string) => {
    setBusy(key);
    try {
      await api.post(path, body);
      toast.success(success);
      await onChanged();
      return true;
    } catch (error) {
      toast.error("Nicht möglich", errorText(error));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const base = `/api/v1/setter/conversations/${detail.id}`;
  const send = async () => {
    const body = detail.windowOpen && !templateId ? { text, requestId: crypto.randomUUID() } : { templateId, requestId: crypto.randomUUID() };
    if (await act("send", `${base}/send`, body, "Nachricht eingeplant")) {
      setText("");
      setTemplateId("");
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-ink-200/70 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-ink-900">
            {detail.lead ? (
              <Link href={`/leads/${detail.lead.id}`} className="hover:underline">
                {detail.lead.name}
              </Link>
            ) : (
              detail.phone
            )}
          </h3>
          <span className="text-xs text-ink-500">{detail.phone}</span>
          <Badge tone={AI_TONE[detail.aiState] ?? "neutral"}>{detail.aiStateLabel}</Badge>
          {detail.phaseLabel ? <Badge tone="brand">Phase: {detail.phaseLabel}</Badge> : null}
          {detail.lead?.score !== null && detail.lead?.score !== undefined ? <Badge>Score {detail.lead.score}</Badge> : null}
          {detail.hotReason ? <Badge tone="danger">Hot Lead</Badge> : null}
          {closed ? <Badge>Geschlossen</Badge> : null}
        </div>
        {canSend && !closed ? (
          <div className="flex flex-wrap items-center gap-2">
            {detail.aiState === "ACTIVE" ? (
              <Button size="sm" icon={<Hand className="h-4 w-4" />} loading={busy === "take"} onClick={() => void act("take", `${base}/take-over`, undefined, "Übernommen – die KI ist für dieses Gespräch pausiert.")}>
                Übernehmen
              </Button>
            ) : null}
            {detail.aiState === "PAUSED" && !stopped ? (
              <Button size="sm" icon={<RotateCcw className="h-4 w-4" />} loading={busy === "resume"} onClick={() => void act("resume", `${base}/resume`, undefined, "An die KI zurückgegeben")}>
                An KI zurückgeben
              </Button>
            ) : null}
            <Select
              className="h-8 w-auto text-xs"
              aria-label="Zuweisen"
              value={detail.owner?.id ?? ""}
              onChange={(event) => void act("assign", `${base}/assign`, { userId: event.target.value || null }, "Zuweisung gespeichert")}
            >
              <option value="">Niemandem zugewiesen</option>
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.id === currentUserId ? `${member.name} (ich)` : member.name}
                </option>
              ))}
            </Select>
            <Button size="sm" variant="ghost" icon={<XCircle className="h-4 w-4" />} loading={busy === "close"} onClick={() => void act("close", `${base}/close`, undefined, "Gespräch geschlossen")}>
              Schließen
            </Button>
          </div>
        ) : null}
      </div>

      <div className="grid flex-1 xl:grid-cols-[1fr_260px]">
        <div className="flex min-h-[360px] flex-col">
          <div className="max-h-[520px] flex-1 space-y-2 overflow-y-auto bg-ink-50/50 px-4 py-3">
            {detail.messages.map((message) => {
              const out = message.direction === "OUT";
              const failed = message.status === "BLOCKED" || message.status === "FAILED" || message.status === "CANCELLED";
              return (
                <div key={message.id} className={cn("flex", out ? "justify-end" : "justify-start")}>
                  <div className={cn("max-w-[85%] rounded-lg px-3 py-2 text-sm shadow-sm", out ? (failed ? "bg-ink-100 text-ink-500" : "bg-brand-50 text-ink-900") : "bg-white text-ink-900")}>
                    <div className="whitespace-pre-wrap break-words">{message.body}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-2xs text-ink-500">
                      <span>{out ? (message.author === "user" ? (message.authorName ?? "Team") : "Setter") : "Lead"}</span>
                      {out ? <span>· {message.purposeLabel}</span> : null}
                      {message.templateName ? <span>· Vorlage {message.templateName}</span> : null}
                      {out ? <span className={cn(failed && "font-medium text-danger-600")}>· {message.statusLabel}</span> : null}
                      {message.blockReasonLabel ? <span className="text-danger-600">· {message.blockReasonLabel}</span> : null}
                      {message.sandbox ? <span className="text-warning-700">· Test</span> : null}
                      <span>· {hydrated ? formatDateTime(message.sentAt ?? message.scheduledFor ?? message.createdAt) : ""}</span>
                    </div>
                    {message.error ? <div className="mt-1 text-2xs text-danger-600">{message.error}</div> : null}
                  </div>
                </div>
              );
            })}
            <div ref={endRef} />
          </div>

          {canSend && !closed && !stopped ? (
            <div className="space-y-2 border-t border-ink-200/70 p-3">
              <p className="text-xs text-ink-500">
                {detail.windowOpen
                  ? `24-Stunden-Fenster offen${hydrated && detail.windowUntil ? ` bis ${formatDateTime(detail.windowUntil)}` : ""} – freier Text möglich. Selbst schreiben übernimmt das Gespräch.`
                  : "Das 24-Stunden-Fenster ist geschlossen: Bitte eine genehmigte Vorlage wählen."}
              </p>
              {detail.windowOpen ? <Textarea rows={2} value={text} placeholder="Nachricht schreiben …" onChange={(event) => setText(event.target.value)} /> : null}
              <div className="flex flex-wrap gap-2">
                <Select className="w-auto flex-1" value={templateId} onChange={(event) => setTemplateId(event.target.value)} aria-label="Vorlage">
                  <option value="">{detail.windowOpen ? "Oder genehmigte Vorlage senden …" : "Genehmigte Vorlage wählen …"}</option>
                  {detail.templates.map((template) => (
                    <option key={template.id} value={template.id}>{template.name}</option>
                  ))}
                </Select>
                <Button variant="primary" size="sm" icon={<Send className="h-4 w-4" />} loading={busy === "send"} disabled={templateId ? false : !detail.windowOpen || !text.trim()} onClick={() => void send()}>
                  Senden
                </Button>
              </div>
            </div>
          ) : stopped ? (
            <p className="border-t border-ink-200/70 p-3 text-xs text-danger-700">Der Kontakt hat sich abgemeldet oder ist gesperrt – es kann nichts mehr gesendet werden.</p>
          ) : null}

          {sandbox && canManage && !closed ? (
            <div className="flex gap-2 border-t border-dashed border-warning-500/40 bg-warning-50/60 p-3">
              <FlaskConical className="mt-2 h-4 w-4 shrink-0 text-warning-700" />
              <Input value={testText} placeholder="Antwort des Leads simulieren (Testmodus)" onChange={(event) => setTestText(event.target.value)} />
              <Button
                size="sm"
                loading={busy === "inbound"}
                disabled={!testText.trim()}
                onClick={async () => {
                  if (await act("inbound", "/api/v1/setter/sandbox/inbound", { conversationId: detail.id, text: testText }, "Eingang simuliert – die KI antwortet in wenigen Sekunden.")) setTestText("");
                }}
              >
                Eingang simulieren
              </Button>
            </div>
          ) : null}
        </div>

        <aside className="space-y-3 border-t border-ink-200/70 p-4 text-sm xl:border-l xl:border-t-0">
          {detail.handoverReason ? (
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-ink-500">Übergabe</div>
              <p className="mt-1 text-ink-800">{detail.handoverReason}</p>
              {detail.handoverSummary ? <p className="mt-1 whitespace-pre-wrap text-xs text-ink-600">{detail.handoverSummary}</p> : null}
            </div>
          ) : null}
          {detail.hotReason ? (
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-ink-500">Hot Lead</div>
              <p className="mt-1 text-ink-800">{detail.hotReason}</p>
            </div>
          ) : null}
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-ink-500">Erfasste Angaben</div>
            {detail.collected.length ? (
              <dl className="mt-1 space-y-1">
                {detail.collected.map((entry) => (
                  <div key={entry.key}>
                    <dt className="text-xs text-ink-500">{entry.label}{entry.required ? " *" : ""}</dt>
                    <dd className={cn("text-ink-800", !entry.value && "text-ink-400")}>{entry.value ?? "offen"}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="mt-1 text-xs text-ink-400">Keine Qualifizierungsfragen eingerichtet.</p>
            )}
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-ink-500">Termin</div>
            <p className="mt-1 text-ink-800">{detail.appointment ? detail.appointment.label : "Kein künftiger Termin"}</p>
          </div>
          {detail.lead?.qualificationStatus ? (
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-ink-500">Qualifizierung</div>
              <p className="mt-1 text-ink-800">{QUALIFICATION[detail.lead.qualificationStatus] ?? detail.lead.qualificationStatus}</p>
            </div>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

const QUALIFICATION: Record<string, string> = { qualified: "Qualifiziert", not_qualified: "Nicht qualifiziert", review: "Prüfen", unknown: "Offen" };

function NewTestConversation({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (conversationId: string) => Promise<void> }) {
  const toast = useToast();
  const [phone, setPhone] = React.useState("+49 151 00000000");
  const [name, setName] = React.useState("Test Lead");
  const [text, setText] = React.useState("Hallo, ich interessiere mich für euer Angebot.");
  const [busy, setBusy] = React.useState(false);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Testgespräch starten"
      description="Simuliert eine eingehende WhatsApp-Nachricht über die Testverbindung – gleiche Verarbeitung wie echte Nachrichten, aber ohne Zustellung."
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>Abbrechen</Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const result = await api.post<{ conversationId: string | null }>("/api/v1/setter/sandbox/inbound", { phone, name, text });
                toast.success("Testnachricht eingegangen");
                if (result.conversationId) await onCreated(result.conversationId);
              } catch (error) {
                toast.error("Nicht möglich", errorText(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            Nachricht simulieren
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Rufnummer (Test)"><Input value={phone} onChange={(event) => setPhone(event.target.value)} /></Field>
        <Field label="Name"><Input value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label="Nachricht"><Textarea rows={3} value={text} onChange={(event) => setText(event.target.value)} /></Field>
      </div>
    </Modal>
  );
}
