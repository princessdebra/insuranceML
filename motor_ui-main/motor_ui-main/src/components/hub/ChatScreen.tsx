import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useHub } from "./HubProvider";
import { useSpeechToText } from "@/hooks/useSpeechToText";
import {
  Appointment, ChatMessage, formatSlot, getThread, listThreads, sendMessageHttp, negotiateAppointment, proposeSlot, RepairShop,
  scheduleAppointment, ThreadSummary,
} from "@/lib/hub";

// Two-way conversation between an analyst and a repair shop: thread list on the
// left, live messages on the right. Everything arrives over the hub WebSocket.

const STATUS: Record<string, { label: string; cls: string }> = {
  awaiting_shop: { label: "Awaiting reply", cls: "bg-amber-100 text-amber-800 border-amber-200" },
  negotiating: { label: "Agreeing a time", cls: "bg-sky-100 text-sky-800 border-sky-200" },
  scheduled: { label: "Scheduled", cls: "bg-emerald-100 text-emerald-800 border-emerald-200" },
};

const timeLabel = (iso: string) => {
  const d = new Date(iso.replace(" ", "T") + "Z");
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-KE", { day: "numeric", month: "short" });
};

export default function ChatScreen({ basePath, threadId }: { basePath: string; threadId?: string }) {
  const hub = useHub();
  const navigate = useNavigate();
  const role = hub.role as "analyst" | "repair_shop" | "siu";
  const me = hub.userId;
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);

  const reloadThreads = useCallback(async () => {
    try { setThreads((await listThreads(role, me)).threads); } finally { setLoadingList(false); }
  }, [role, me]);
  useEffect(() => { reloadThreads(); }, [reloadThreads]);

  // Keep the sidebar live: last message, unread counts, new threads.
  useEffect(() => hub.subscribe((ev) => {
    if (ev.type === "message") {
      const m: ChatMessage = ev.message;
      setThreads((cur) => {
        if (!cur.some((t) => t.thread_id === m.thread_id)) { reloadThreads(); return cur; }
        return cur
          .map((t) => t.thread_id === m.thread_id
            ? { ...t, last_message: m, unread: m.sender_role !== role && m.sender_role !== "system" && m.thread_id !== threadId ? t.unread + 1 : t.unread }
            : t)
          .sort((a, b) => ((b.last_message?.created_at || "") > (a.last_message?.created_at || "") ? 1 : -1));
      });
    } else if (ev.type === "appointment") {
      reloadThreads();
    }
  }), [hub, role, threadId, reloadThreads]);

  const active = threads.find((t) => t.thread_id === threadId);
  const totalUnread = threads.reduce((n, t) => n + t.unread, 0);

  return (
    <div className="flex h-[calc(100vh-4rem)] bg-card overflow-hidden">
      {/* conversations */}
      <aside className={`${threadId ? "hidden md:flex" : "flex"} w-full md:w-[340px] shrink-0 flex-col border-r border-border`}>
        <div className="px-5 py-4 border-b border-border flex items-center justify-between">
          <div>
            <h2 className="text-base font-black text-foreground">Conversations</h2>
            <p className="text-[11px] text-muted-foreground">{threads.length} thread{threads.length === 1 ? "" : "s"}{totalUnread ? ` · ${totalUnread} unread` : ""}</p>
          </div>
          <span className={`text-[10px] font-bold flex items-center gap-1 ${hub.connected ? "text-emerald-600" : "text-muted-foreground"}`}>
            <span className={`size-1.5 rounded-full ${hub.connected ? "bg-emerald-500" : "bg-muted-foreground"}`} />{hub.connected ? "Live" : "Offline"}
          </span>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-border">
          {loadingList && <p className="p-6 text-xs text-muted-foreground">Loading…</p>}
          {!loadingList && threads.length === 0 && (
            <div className="p-8 text-center text-xs text-muted-foreground">
              <span className="material-symbols-outlined text-3xl block mb-2">forum</span>
              {role === "analyst" ? "No conversations yet. Use “Assign repair shop” or “Escalate to SIU” on a claim to start one." : role === "siu" ? "No escalations yet. They appear here when an analyst escalates a claim." : "No conversations yet. They appear here when an analyst contacts you."}
            </div>
          )}
          {threads.map((t) => {
            const st = t.appointment ? STATUS[t.appointment.status] : null;
            return (
              <button
                key={t.thread_id}
                type="button"
                onClick={() => navigate(`${basePath}/${t.thread_id}`)}
                className={`w-full text-left px-5 py-3.5 flex gap-3 hover:bg-muted/40 transition-colors ${t.thread_id === threadId ? "bg-primary/5" : ""}`}
              >
                <div className="relative shrink-0">
                  <div className="size-11 rounded-full bg-primary/15 text-primary flex items-center justify-center font-black text-sm">
                    {t.counterpart.split(" ").slice(0, 2).map((w) => w[0]).join("").toUpperCase()}
                  </div>
                  <span className={`absolute bottom-0 right-0 size-3 rounded-full border-2 border-card ${t.online ? "bg-emerald-500" : "bg-slate-300"}`} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <p className={`text-sm truncate ${t.unread ? "font-black" : "font-bold"} text-foreground`}>{t.counterpart}</p>
                    {t.last_message && <span className="text-[10px] text-muted-foreground shrink-0">{timeLabel(t.last_message.created_at)}</span>}
                  </div>
                  <p className="text-[11px] text-muted-foreground truncate">{t.claim_id}{t.counterpart_sub && role === "analyst" ? ` · ${t.counterpart_sub}` : ""}</p>
                  <div className="flex items-center justify-between gap-2 mt-1">
                    <p className={`text-xs truncate ${t.unread ? "text-foreground font-semibold" : "text-muted-foreground"}`}>
                      {t.last_message ? ((t.last_message.sender_role === role && (role !== "siu" || t.last_message.sender_id === me)) ? "You: " : (t.kind === "siu" && t.last_message.sender_role === "siu" && t.last_message.sender_name ? `${t.last_message.sender_name}: ` : "")) + t.last_message.body : "No messages yet"}
                    </p>
                    {t.unread > 0 && <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-primary text-primary-foreground text-[10px] font-black flex items-center justify-center shrink-0">{t.unread}</span>}
                  </div>
                  {st && <span className={`inline-block mt-1.5 text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border ${st.cls}`}>{st.label}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* thread */}
      <section className={`${threadId ? "flex" : "hidden md:flex"} flex-1 min-w-0 flex-col`}>
        {threadId ? (
          <Thread key={threadId} threadId={threadId} role={role} me={me} summary={active} onBack={() => navigate(basePath)} onChanged={reloadThreads} />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-center text-muted-foreground p-8">
            <span className="material-symbols-outlined text-5xl mb-3">chat</span>
            <p className="text-sm font-bold text-foreground">Select a conversation</p>
            <p className="text-xs mt-1 max-w-xs">Messages are delivered instantly and the history is kept, so you can pick up where you left off.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function Thread({ threadId, role, me, summary, onBack, onChanged }: {
  threadId: string; role: "analyst" | "repair_shop" | "siu"; me: string; summary?: ThreadSummary; onBack: () => void; onChanged: () => void;
}) {
  const hub = useHub();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [shop, setShop] = useState<RepairShop | null>(null);
  const [claimId, setClaimId] = useState<string>(summary?.claim_id || "");
  const [kind, setKind] = useState<"repair_shop" | "siu">(summary?.kind || "repair_shop");
  const isSiu = kind === "siu";
  const [analystName, setAnalystName] = useState("");
  const [appt, setAppt] = useState<Appointment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [peerTyping, setPeerTyping] = useState(false);
  const [lang, setLang] = useState<"en" | "sw">(() => (localStorage.getItem("hubLang") as "en" | "sw") || "en");
  const [busy, setBusy] = useState(false);
  const [proposing, setProposing] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout>>();
  const lastTypingSent = useRef(0);
  const peerTimer = useRef<ReturnType<typeof setTimeout>>();

  const speech = useSpeechToText({ onTranscript: (t) => setText((cur) => (cur ? cur + " " : "") + t), language: lang });
  useEffect(() => { try { localStorage.setItem("hubLang", lang); } catch { /* ignore */ } }, [lang]);

  const load = useCallback(async () => {
    try {
      const r = await getThread(threadId, role, me);
      setMessages(r.messages); setKind((r.thread.kind as any) || "repair_shop"); setShop(r.shop); setClaimId(r.thread.claim_id); setAnalystName(r.analyst_name); setAppt(r.appointment);
      onChanged();
    } catch (e: any) { setError(e.message); }
  }, [threadId, role, me, onChanged]);
  useEffect(() => { load(); }, [load]);

  // Tell the server which thread is on screen so it marks things read instead of notifying.
  useEffect(() => {
    hub.setFocus(threadId);
    return () => hub.setFocus(null);
  }, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (hub.connected) hub.setFocus(threadId); }, [hub.connected]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => hub.subscribe((ev) => {
    if (ev.thread_id && ev.thread_id !== threadId && ev.type !== "message") return;
    if (ev.type === "message" && ev.message.thread_id === threadId) {
      const m: ChatMessage = ev.message;
      setMessages((cur) => (cur.some((x) => x.msg_id === m.msg_id) ? cur : [...cur.filter((x) => !(x.msg_id < 0 && x.body === m.body && x.sender_role === m.sender_role)), m]));
      if (m.sender_role !== role) setPeerTyping(false);
    } else if (ev.type === "error") {
      setError(ev.detail || "Message could not be sent");
      setMessages((cur) => cur.filter((x) => x.msg_id > 0));
    } else if (ev.type === "read" && ev.thread_id === threadId && ev.by_role !== role) {
      setMessages((cur) => cur.map((m) => (m.sender_role === role && m.msg_id <= ev.upto && !m.read_at ? { ...m, read_at: "now" } : m)));
    } else if (ev.type === "typing" && ev.thread_id === threadId && ev.from_role !== role) {
      setPeerTyping(!!ev.typing);
      clearTimeout(peerTimer.current);
      if (ev.typing) peerTimer.current = setTimeout(() => setPeerTyping(false), 4500);
    } else if (ev.type === "appointment" && ev.appointment?.thread_id === threadId) {
      setAppt(ev.appointment);
    }
  }), [hub, threadId, role]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages.length, peerTyping]);

  const sendTyping = (typing: boolean) => hub.send({ type: "typing", thread_id: threadId, typing });
  const onChange = (v: string) => {
    setText(v);
    const now = Date.now();
    if (now - lastTypingSent.current > 2500) { sendTyping(true); lastTypingSent.current = now; }
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => { sendTyping(false); lastTypingSent.current = 0; }, 2800);
  };

  const send = () => {
    const body = text.trim();
    if (!body) return;
    if (speech.listening) speech.stop();
    const clientId = `c${Date.now()}`;
    const ok = hub.send({ type: "send", thread_id: threadId, body, client_id: clientId });
    if (!ok) {
      // Live connection is down: still deliver (and save) the message over HTTP.
      sendMessageHttp(threadId, role, me, body)
        .then((r) => setMessages((cur) => (cur.some((x) => x.msg_id === r.message.msg_id) ? cur.filter((x) => x.msg_id > 0) : [...cur.filter((x) => x.msg_id > 0), r.message])))
        .catch((e) => { setError(e.message); setMessages((cur) => cur.filter((x) => x.msg_id > 0)); });
      setError("Live connection is down, sent without live delivery. Reconnecting…");
    } else setError(null);
    setMessages((cur) => [...cur, {
      msg_id: -Number(clientId.replace(/\D/g, "").slice(-9)), thread_id: threadId, sender_role: role, sender_id: me, sender_name: null,
      kind: "text", body, meta: null, created_at: new Date().toISOString().replace("T", " ").slice(0, 19), read_at: null,
    }]);
    setText("");
    sendTyping(false);
  };

  const confirmSlot = async (slot?: { date: string; start: string; end: string }) => {
    if (!appt) return;
    setBusy(true); setError(null);
    try {
      await scheduleAppointment(appt.appt_id, { by_role: role as "analyst" | "repair_shop", by_id: me, ...(slot ? { date: slot.date, start_time: slot.start, end_time: slot.end } : {}) });
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };

  const open = appt && appt.status !== "scheduled" && appt.status !== "cancelled";
  const counterpart = isSiu ? (role === "analyst" ? "SIU team" : analystName) : role === "analyst" ? shop?.name : analystName;
  const claimBase = role === "siu" ? "/siu/claim" : "/analyst/claim";
  const lastRequestId = useMemo(() => [...messages].reverse().find((m) => m.kind === "availability_request")?.msg_id, [messages]);

  return (
    <>
      <header className="px-4 md:px-6 py-3 border-b border-border flex items-center gap-3">
        <button type="button" onClick={onBack} className="md:hidden size-9 rounded-lg border border-border flex items-center justify-center"><span className="material-symbols-outlined">arrow_back</span></button>
        <div className="size-10 rounded-full bg-primary/15 text-primary flex items-center justify-center font-black text-sm shrink-0">
          {(counterpart || "?").split(" ").slice(0, 2).map((w) => w[0]).join("").toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-black text-foreground truncate">{counterpart || "…"}</p>
          <p className="text-[11px] text-muted-foreground truncate">
            {claimId && role !== "repair_shop" ? <Link to={`${claimBase}/${claimId}`} className="text-primary font-bold hover:underline">{claimId}</Link> : claimId}
            {role === "analyst" && !isSiu && shop?.location ? ` · ${shop.location}` : ""}
            {peerTyping ? " · typing…" : ""}
          </p>
        </div>
        {role === "analyst" && !isSiu && shop && (
          <span className={`hidden sm:inline text-[10px] font-black uppercase tracking-wider px-2 py-1 rounded-full border ${shop.availability === "busy" ? "bg-amber-100 text-amber-800 border-amber-200" : "bg-emerald-100 text-emerald-800 border-emerald-200"}`}>
            {shop.availability === "busy" ? "Busy" : "Available"}
          </span>
        )}
        {role === "analyst" && !isSiu && shop?.phone && (
          <a href={`tel:${shop.phone.split(",")[0].trim()}`} className="size-9 rounded-full border border-border flex items-center justify-center text-primary hover:bg-primary/10" title={`Call ${shop.phone}`}>
            <span className="material-symbols-outlined text-[20px]">call</span>
          </a>
        )}
      </header>

      {/* appointment strip */}
      {appt && appt.status !== "cancelled" && (
        <div className={`px-4 md:px-6 py-3 border-b border-border flex flex-wrap items-center gap-x-4 gap-y-2 ${appt.status === "scheduled" ? "bg-emerald-50" : "bg-amber-50/60"}`}>
          <span className="material-symbols-outlined text-[20px] text-foreground/70">{appt.status === "scheduled" ? "event_available" : "event"}</span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-black text-foreground">
              {appt.status === "scheduled" ? "Inspection scheduled" : "Proposed inspection"}: {formatSlot(appt.date, appt.start_time, appt.end_time)}
            </p>
            <p className="text-[11px] text-muted-foreground truncate">{appt.shop_name}{appt.shop_location ? ` · ${appt.shop_location}` : ""}</p>
          </div>
          {open && (
            <div className="flex items-center gap-2">
              {role === "repair_shop" && (
                <>
                  <button disabled={busy} onClick={() => confirmSlot()} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-60">I'm free — confirm</button>
                  {appt.status === "awaiting_shop" && (
                    <button disabled={busy} onClick={async () => { setBusy(true); try { await negotiateAppointment(appt.appt_id, me); } catch (e: any) { setError(e.message); } finally { setBusy(false); } }}
                      className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted">Not free</button>
                  )}
                </>
              )}
              {role === "analyst" && appt.status === "negotiating" && (
                <button disabled={busy} onClick={() => confirmSlot()} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-60">Confirm this slot</button>
              )}
              <button onClick={() => setProposing((p) => !p)} className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted">Suggest another time</button>
            </div>
          )}
          {proposing && open && (
            <ProposeForm
              onCancel={() => setProposing(false)}
              initial={{ date: appt.date, start: appt.start_time, end: appt.end_time }}
              onSubmit={async (s) => {
                try { await proposeSlot(threadId, { by_role: role as "analyst" | "repair_shop", by_id: me, date: s.date, start_time: s.start, end_time: s.end }); setProposing(false); }
                catch (e: any) { setError(e.message); }
              }}
            />
          )}
        </div>
      )}

      {/* messages */}
      <div className="flex-1 overflow-y-auto px-4 md:px-6 py-5 space-y-2.5 bg-muted/20">
        {messages.length === 0 && <p className="text-center text-xs text-muted-foreground py-10">No messages yet — say hello.</p>}
        {messages.map((m, i) => {
          // In the SIU channel every investigator shares the role, so ownership is decided by who sent it.
          const mine = m.sender_role === role && (role !== "siu" || m.sender_id === me);
          const prev = messages[i - 1];
          const newDay = !prev || prev.created_at.slice(0, 10) !== m.created_at.slice(0, 10);
          return (
            <div key={`${m.msg_id}-${i}`}>
              {newDay && <p className="text-center text-[10px] font-bold text-muted-foreground uppercase tracking-wider my-3">{new Date(m.created_at.replace(" ", "T") + "Z").toLocaleDateString("en-KE", { weekday: "long", day: "numeric", month: "long" })}</p>}
              {m.sender_role === "system" ? (
                <p className="text-center text-[11px] text-muted-foreground bg-card border border-border rounded-full px-3 py-1 w-fit mx-auto">{m.body}</p>
              ) : (
                <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                  <div className={`max-w-[82%] md:max-w-[65%] rounded-2xl px-3.5 py-2 shadow-sm ${mine ? "bg-primary text-primary-foreground rounded-br-md" : "bg-card border border-border text-foreground rounded-bl-md"}`}>
                    {m.kind === "availability_request" && <p className={`text-[9px] font-black uppercase tracking-wider mb-1 ${mine ? "text-white/70" : "text-primary"}`}>Availability request</p>}
                    {m.kind === "callback_request" && <p className={`text-[9px] font-black uppercase tracking-wider mb-1 flex items-center gap-1 ${mine ? "text-white/70" : "text-primary"}`}><span className="material-symbols-outlined text-[12px]">phone_callback</span>Callback requested</p>}
                    {m.kind === "proposal" && <p className={`text-[9px] font-black uppercase tracking-wider mb-1 ${mine ? "text-white/70" : "text-primary"}`}>Suggested time</p>}
                    {isSiu && (
                      <p className={`text-[10px] font-black mb-1 ${mine ? "text-white/85" : "text-primary"}`}>
                        {m.sender_name || m.sender_id}
                        <span className={`font-semibold ${mine ? "text-white/70" : "text-muted-foreground"}`}> · {m.sender_role === "siu" ? `${m.sender_id} · SIU` : "Analyst"}</span>
                      </p>
                    )}
                    {m.kind === "escalation" && <p className={`text-[9px] font-black uppercase tracking-wider mb-1 flex items-center gap-1 ${mine ? "text-white/80" : "text-amber-700"}`}><span className="material-symbols-outlined text-[12px]">priority_high</span>Escalated to SIU</p>}
                    <p className="text-sm whitespace-pre-wrap break-words leading-snug">{m.body}</p>
                    {role !== "repair_shop" && Array.from(new Set(m.body.match(/CLM-[A-Z0-9-]+/g) || [])).map((cid) => (
                      <Link key={cid} to={`${claimBase}/${cid}`}
                        className={`mt-2 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-bold border ${mine ? "bg-white/15 border-white/30 text-white hover:bg-white/25" : "bg-primary/5 border-primary/30 text-primary hover:bg-primary/10"} mr-1.5`}>
                        <span className="material-symbols-outlined text-[14px]">open_in_new</span>Open claim {cid}
                      </Link>
                    ))}
                    {m.kind === "proposal" && !mine && open && appt && m.meta && (
                      <button disabled={busy} onClick={() => confirmSlot({ date: m.meta!.date, start: m.meta!.start, end: m.meta!.end })}
                        className="mt-2 px-3 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-bold hover:bg-emerald-700">Accept this time</button>
                    )}
                    {m.kind === "availability_request" && !mine && role === "repair_shop" && open && appt && m.msg_id === lastRequestId && (
                      <p className="mt-1.5 text-[10px] opacity-70">Use the buttons above to confirm or suggest another time.</p>
                    )}
                    <p className={`text-[10px] mt-1 flex items-center justify-end gap-1 ${mine ? "text-white/70" : "text-muted-foreground"}`}>
                      {timeLabel(m.created_at)}
                      {mine && (
                        <span className={`material-symbols-outlined text-[14px] ${m.read_at ? "text-sky-300" : ""}`} title={m.read_at ? "Read" : m.msg_id < 0 ? "Sending" : "Delivered"}>
                          {m.msg_id < 0 ? "schedule" : "done_all"}
                        </span>
                      )}
                    </p>
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {peerTyping && (
          <div className="flex justify-start">
            <div className="bg-card border border-border rounded-2xl rounded-bl-md px-4 py-3 shadow-sm flex gap-1" aria-label="typing">
              {[0, 150, 300].map((d) => <span key={d} className="size-1.5 rounded-full bg-muted-foreground/60 animate-bounce" style={{ animationDelay: `${d}ms` }} />)}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* composer */}
      <div className="border-t border-border p-3 md:p-4 bg-card">
        {(error || speech.error) && <p className="text-xs text-destructive font-medium mb-2">{error || speech.error}</p>}
        {speech.listening && <p className="text-xs text-destructive font-bold mb-2 flex items-center gap-1.5"><span className="size-2 rounded-full bg-destructive animate-pulse" />Listening ({lang === "sw" ? "Kiswahili" : "English"}) — tap the mic to stop</p>}
        {speech.transcribing && <p className="text-xs text-muted-foreground mb-2">Turning your voice into text…</p>}
        <div className="flex items-end gap-2">
          {speech.supported && (
            <div className="flex flex-col items-center gap-1 shrink-0">
              <button type="button" onClick={() => (speech.listening ? speech.stop() : speech.start())} disabled={speech.transcribing}
                className={`size-11 rounded-full flex items-center justify-center border ${speech.listening ? "bg-destructive text-destructive-foreground border-destructive" : "border-border text-foreground hover:bg-muted"}`}
                title={speech.listening ? "Stop recording" : "Speak your message"}>
                <span className="material-symbols-outlined">{speech.listening ? "stop" : "mic"}</span>
              </button>
              <div className="flex rounded-full border border-border overflow-hidden text-[9px] font-black">
                {(["en", "sw"] as const).map((l) => (
                  <button key={l} type="button" disabled={speech.listening} onClick={() => setLang(l)} className={`px-1.5 py-0.5 ${lang === l ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{l.toUpperCase()}</button>
                ))}
              </div>
            </div>
          )}
          <textarea
            value={text}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
            rows={1}
            placeholder={lang === "sw" ? "Andika ujumbe…" : "Type a message…"}
            className="flex-1 resize-none rounded-2xl border border-border bg-background px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-primary/30 max-h-32"
          />
          <button type="button" onClick={send} disabled={!text.trim()} className="size-11 rounded-full bg-primary text-primary-foreground flex items-center justify-center disabled:opacity-40 shrink-0" title="Send">
            <span className="material-symbols-outlined">send</span>
          </button>
        </div>
      </div>
    </>
  );
}

function ProposeForm({ initial, onSubmit, onCancel }: {
  initial: { date: string; start: string; end: string }; onSubmit: (s: { date: string; start: string; end: string }) => void; onCancel: () => void;
}) {
  const [s, setS] = useState(initial);
  return (
    <div className="w-full flex flex-wrap items-end gap-2 pt-1">
      <label className="text-[10px] font-bold text-muted-foreground">Date<input type="date" value={s.date} onChange={(e) => setS({ ...s, date: e.target.value })} className="block mt-0.5 rounded-lg border border-border bg-background px-2 py-1.5 text-xs" /></label>
      <label className="text-[10px] font-bold text-muted-foreground">From<input type="time" value={s.start} onChange={(e) => setS({ ...s, start: e.target.value })} className="block mt-0.5 rounded-lg border border-border bg-background px-2 py-1.5 text-xs" /></label>
      <label className="text-[10px] font-bold text-muted-foreground">To<input type="time" value={s.end} onChange={(e) => setS({ ...s, end: e.target.value })} className="block mt-0.5 rounded-lg border border-border bg-background px-2 py-1.5 text-xs" /></label>
      <button onClick={() => onSubmit(s)} className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold">Send suggestion</button>
      <button onClick={onCancel} className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold">Cancel</button>
    </div>
  );
}
