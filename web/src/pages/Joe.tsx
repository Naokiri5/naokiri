import { SectionIndex } from '../components/SectionIndex';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, fmt, streamState, useApi } from '../api';
import { Icon } from '../brand';
import { Action, Card, ErrorLine, Page } from '../ui';
import joeImage from '../assets/trader-joe.webp';
import { useRibbon, type ShellState } from '../StatusRibbon';
import { usePaperSessionObservation } from '../paperSessionObservation';
import { JOE_MESSAGE_LIMIT, readJoeHistory, readJoeReply, readPaperReview } from '../components/trader-joe/chatHistory';
import { TraderJoeStudio } from '../components/trader-joe/TraderJoeStudio';
import './Joe.css';

const prompts = [
  { label: 'FAST paper readiness', command: 'session FAST PAPER' },
  { label: 'DEEP paper readiness', command: 'session DEEP PAPER' },
  { label: 'Market briefing', command: 'brief' },
  { label: 'Paper portfolio', command: 'portfolio' },
];

function JoeAvatar({ thinking = false }: { thinking?: boolean }) {
  return <span className="mia-joe-avatar" data-thinking={thinking} aria-hidden="true"><img src={joeImage} alt="" width="800" height="800" /></span>;
}

function PaperReview({ shell }: { shell: ShellState }) {
  const { stale } = useRibbon(shell);
  if (stale || shell.error || shell.requestedAt === null || !streamState.connected ||
      shell.data?.mode !== 'PAPER' || shell.data.offline !== false || shell.data.liveAllowed !== false ||
      shell.data.control?.pausedNewOrders !== false || shell.data.control?.emergency !== false) return null;
  // Unmount the action when the server status is lost so results cannot resurface on reconnect.
  return <ReviewAction />;
}

const reviewSources = { OPENAI: 'OpenAI', CACHE: 'Cached OpenAI review', LOCAL: 'Local summary' };

function ReviewAction() {
  const [result, setResult] = useState<ReturnType<typeof readPaperReview>>(null);
  const inFlight = useRef<{ request: AbortController; done: Promise<void> } | null>(null);
  useEffect(() => () => { inFlight.current?.request.abort(); }, []);

  function review() {
    if (inFlight.current) return inFlight.current.done;
    const request = new AbortController();
    const done = loadReview(request);
    inFlight.current = { request, done };
    return done;
  }

  async function loadReview(request: AbortController) {
    const timeout = window.setTimeout(() => request.abort(), 30_000);
    setResult(null);
    try {
      const raw = await api<unknown>('/api/joe/paper-review', { body: { confirm: true }, signal: request.signal, cache: 'no-store' });
      const parsed = readPaperReview(raw);
      if (!parsed) throw new Error('PAPER review unavailable.');
      if (!request.signal.aborted) setResult(parsed);
    } catch {
      throw new Error('The PAPER review is unavailable. Check the server connection and settings.');
    } finally {
      window.clearTimeout(timeout);
      inFlight.current = null;
    }
  }

  return <section className="mia-joe-review" aria-label="PAPER decision review">
    <span className="hint">This review may use API credits. Only aggregate decision and risk counts go to OpenAI.</span>
    <Action label="Review PAPER decisions" className="sm" run={review} />
    {result && <div role="status">
      <div className="hint">{reviewSources[result.source]} · Advisory only
        {result.asOf !== null && <> · As of <time dateTime={new Date(result.asOf).toISOString()}>{fmt.time(result.asOf)}</time></>}
      </div>
      <p>{result.reply}</p>
    </div>}
  </section>;
}

type ChatActivity = 'idle' | 'composing' | 'waiting';
type DirectReply = { question: string; answer: string; receivedAt: number };

function Chat({ context, compact = false, onActivity, shell }: { context?: string; compact?: boolean; shell?: ShellState; onActivity?: (activity: ChatActivity) => void }) {
  const { data, error, reload, requestedAt, loading } = useApi<unknown>('/api/joe', { nonOverlapping: true });
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [tools, setTools] = useState<string[]>([]);
  const [lastConfirmed, setLastConfirmed] = useState<ReturnType<typeof readJoeHistory>>(null);
  const [directReply, setDirectReply] = useState<DirectReply | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const inFlight = useRef<AbortController | null>(null);
  const parsed = useMemo(() => readJoeHistory(data), [data]);
  const confirmed = error === null ? parsed : null;
  const conversation = confirmed ?? lastConfirmed;
  const history = conversation?.history ?? [];
  const historyError = error !== null || (requestedAt !== null && !parsed);
  const latestReply = directReply && (!confirmed || requestedAt === null || requestedAt < directReply.receivedAt) ? directReply : null;
  const empty = !!confirmed && !history.length && !pending && !latestReply;
  const latest = history.at(-1)?.id;
  const contextPrefix = conversation?.llm && context ? '[viewing ' + context.slice(0, 160) + '] ' : '';
  const mode = confirmed ? (confirmed.llm ? 'Conversation mode' : 'Command mode') : historyError ? 'Mode unverified' : 'Connecting…';

  useEffect(() => {
    if (!confirmed || requestedAt === null) return;
    setLastConfirmed(confirmed);
    // Only a validated history request sent after the POST can replace its direct response.
    setDirectReply((reply) => reply && requestedAt >= reply.receivedAt ? null : reply);
  }, [confirmed, requestedAt]);
  useEffect(() => () => { inFlight.current?.abort(); }, []);

  useEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [latest, latestReply, pending]);
  const activity: ChatActivity = pending ? 'waiting' : message.trim() ? 'composing' : 'idle';
  useEffect(() => { onActivity?.(activity); }, [activity, onActivity]);

  async function send(text: string) {
    const question = text.trim();
    if (!question || inFlight.current) return;
    if (contextPrefix.length + question.length > JOE_MESSAGE_LIMIT) {
      setSendError('Shorten your message before sending.');
      return;
    }
    const request = new AbortController();
    inFlight.current = request;
    setPending(question);
    setSendError(null);
    try {
      const response = readJoeReply(await api<unknown>('/api/joe', { body: { message: contextPrefix + question }, signal: request.signal }));
      setMessage('');
      setTools(response?.toolsUsed ?? []);
      if (response) setDirectReply({ question, answer: response.reply, receivedAt: performance.now() });
      else setSendError('Joe’s reply could not be read. Refresh the conversation for the recorded response.');
      void reload();
    } catch (cause) {
      if (request.signal.aborted) return;
      setMessage(question);
      setSendError(cause instanceof Error ? cause.message : 'Message could not be sent.');
    } finally {
      inFlight.current = null;
      if (!request.signal.aborted) setPending(null);
    }
  }

  return <div className={'mia-chat' + (compact ? ' mia-chat-compact' : '')}>
    <div className="mia-chat-header">
      {compact
        ? <><JoeAvatar thinking={!!pending} /><div><strong>Trader Joe</strong><div className="hint">{mode}</div></div></>
        : <><h2>Conversation</h2><span className="mia-chat-mode">{mode}</span></>}
      {context && <span className="hint mia-chat-context">{context}</span>}
    </div>
    <div className="chat mia-chat-transcript" role="log" aria-label="Trader Joe conversation" data-empty={empty} tabIndex={0} ref={transcript}>
      {empty && <div className="mia-chat-empty">
        <p>{confirmed.llm ? 'Ask about a recorded decision or your paper account.' : 'Choose a suggested command or enter your own below.'}</p>
      </div>}
      {history.map((item) => <div key={item.id} className={'msg ' + item.role}>
        <span className="mia-chat-author">{item.role === 'assistant' ? 'Joe' : 'You'} <time dateTime={new Date(item.ts).toISOString()} title={fmt.time(item.ts)}>{new Date(item.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></span>
        {item.content}
      </div>)}
      {latestReply && <>
        <div className="msg user"><span className="mia-chat-author">You</span>{latestReply.question}</div>
        <div className="msg assistant"><span className="mia-chat-author">Joe · Latest reply</span>{latestReply.answer}</div>
      </>}
      {pending && <>
        <div className="msg user"><span className="mia-chat-author">You</span>{pending}</div>
        <div className="msg assistant muted" role="status">Waiting for Joe’s reply…</div>
      </>}
    </div>
    {!!tools.length && !pending && <details className="mia-chat-sources"><summary>Tools used in the latest reply</summary><ul>{tools.map((tool) => <li key={tool}>{tool.replaceAll('_', ' ')}</li>)}</ul></details>}
    <ErrorLine e={sendError} />
    {historyError && <div className="mia-chat-history-recovery">
      <ErrorLine e={lastConfirmed ? 'Conversation history could not be verified. Showing the last confirmed history.' : 'Conversation history could not be verified.'} />
      <button type="button" className="sm" disabled={loading} onClick={() => void reload()}>Refresh conversation</button>
    </div>}
    <div className="mia-chat-composer">
      <div className="mia-chat-prompts" role="group" aria-label="Suggested questions">
        {(compact ? prompts.slice(0, 2) : prompts).map(({ label, command }) => <button key={label} type="button" className="sm" onClick={() => void send(command)} disabled={!!pending}>{label}</button>)}
      </div>
      <form className="mia-chat-form" onSubmit={(event) => { event.preventDefault(); void send(message); }}>
        <input value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Message Trader Joe…" disabled={!!pending}
          maxLength={JOE_MESSAGE_LIMIT - contextPrefix.length} aria-label="Message" />
        <button type="submit" className="primary" disabled={!!pending || !message.trim()}>Send</button>
      </form>
    </div>
    {!compact && confirmed?.paperReview && shell && <PaperReview shell={shell} />}
  </div>;
}

const joeSections = [{ id: 'joe-conversation', label: 'Conversation' }, { id: 'joe-studio', label: 'Studio' }] as const;

export function JoePage({ shell, identityOnly = false }: { shell: ShellState; identityOnly?: boolean }) {
  const [activity, setActivity] = useState<ChatActivity>('idle');
  const observation = usePaperSessionObservation(!identityOnly);
  return <Page title="Trader Joe">
    <SectionIndex sections={joeSections} label="Trader Joe sections" />
    <div className="mia-joe-layout mia-joe-workspace">
      <Card id="joe-conversation" className="mia-joe-conversation" title={identityOnly ? 'Conversation' : undefined}>
        {identityOnly ? <p className="muted" role="status">Conversation unavailable.</p> : <Chat shell={shell} onActivity={setActivity} />}
      </Card>
      <aside id="joe-studio" tabIndex={-1} aria-label="Trader Joe workspace context">
        <TraderJoeStudio shell={shell} chat={activity} identityOnly={identityOnly} observation={observation} />
      </aside>
    </div>
  </Page>;
}

export function JoeDrawer({ context, onClose }: { context: string; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    close.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);
  return <div className="drawer mia-joe-drawer" role="dialog" aria-label="Trader Joe" onKeyDown={(event) => {
    if (event.key === 'Escape') onClose();
  }}>
    <button ref={close} type="button" className="ghost mia-top-icon mia-drawer-close" onClick={onClose} aria-label="Close"><Icon name="close" size={18} /></button>
    <Chat context={context} compact />
  </div>;
}
