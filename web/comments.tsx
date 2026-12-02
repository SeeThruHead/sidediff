import { useAtom } from '@effect/atom-react';
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';

import type { Side, Working } from '../src/protocol';
import { draftAtom } from './drafts';

export const lineLabel = (side: Side, line: number) => `${side === 'deletions' ? 'L' : 'R'}${line}`;

const submitOnEnter = (submit: () => void) => (event: KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.key !== 'Enter') return;
  if (event.shiftKey) return;
  if (event.nativeEvent.isComposing) return;

  event.preventDefault();
  submit();
};

const useSecondsSince = (since: string | undefined) => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (since === undefined) return;

    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);

  return since === undefined ? 0 : Math.max(0, Math.round((now - Date.parse(since)) / 1000));
};

const elapsed = (seconds: number) => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`);

export const WorkingStatus = ({ working }: { working: Working | undefined }) => {
  const seconds = useSecondsSince(working?.since);
  if (working === undefined) return null;

  return (
    <div className="thread-working" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span className="thread-working-text">{working.status ?? 'Agent is working'}</span>
      <span className="thread-working-time">{elapsed(seconds)}</span>
    </div>
  );
};

export const CommentBox = ({
  draftOf,
  placeholder,
  submitLabel,
  autoFocus,
  onSubmit,
  onCancel,
  extra,
}: {
  draftOf: string;
  placeholder: string;
  submitLabel: string;
  autoFocus: boolean;
  onSubmit: (body: string) => void;
  onCancel?: () => void;
  extra?: ReactNode;
}) => {
  const [draft, setDraft] = useAtom(draftAtom(draftOf));
  const input = useRef<HTMLTextAreaElement | null>(null);
  const submit = () => {
    if (draft.trim() === '') return;

    onSubmit(draft.trim());
    setDraft('');
  };
  const cancel = () => {
    if (onCancel === undefined) return;

    setDraft('');
    onCancel();
  };

  useEffect(() => {
    if (!autoFocus) return;

    const frame = requestAnimationFrame(() => {
      const end = input.current?.value.length ?? 0;
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(end, end);
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

  return (
    <>
      <textarea
        ref={input}
        className="comment-input"
        placeholder={placeholder}
        rows={2}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') cancel();
          submitOnEnter(submit)(event);
        }}
      />
      <div className="comment-actions">
        <button className="primary" disabled={draft.trim() === ''} onClick={submit}>
          {submitLabel}
        </button>
        {onCancel && <button onClick={cancel}>Cancel</button>}
        {extra}
      </div>
    </>
  );
};
