import React, { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { API_URL } from '../config/api';

type Seat = { key: string; seat: number; capacity: number };
type Pending = { code: string; seat: number; key: string };
type Phase = 'signed-out' | 'active' | 'releasing';

class ClassroomRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request<T>(action: string, payload: object): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(API_URL + '/api/classroom/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new ClassroomRequestError(response.status,
        typeof body.detail === 'string' ? body.detail : 'Classroom service is unavailable.');
    }
    return await response.json() as T;
  } finally { clearTimeout(timeout); }
}

const Context = createContext<{
  seat: Seat | null; phase: Phase; notice: string;
  activate: (code: string, seat: number) => Promise<void>;
  release: () => Promise<void>;
  authorizeExport: () => Promise<boolean>;
} | null>(null);

export function ClassroomProvider({ children }: { children: ReactNode }) {
  const [seat, setSeat] = useState<Seat | null>(null);
  const [phase, setPhase] = useState<Phase>('signed-out');
  const [notice, setNotice] = useState('');
  const pending = useRef<Pending | null>(null);
  const current = useRef<Seat | null>(null);
  const releasing = useRef(false);
  const busy = useRef(false);

  const clear = () => {
    current.current = null;
    setSeat(null);
    setPhase('signed-out');
    releasing.current = false;
  };

  const activate = async (entered: string, number: number) => {
    if (busy.current || current.current) throw new Error('Finish or sign out of the current classroom session first.');
    const code = entered.trim().toUpperCase();
    busy.current = true;
    try {
      if (pending.current?.code !== code || pending.current?.seat !== number) {
        const { key } = await request<{ key: string }>('challenge', { code, seat: number });
        pending.current = { code, seat: number, key };
      }
      const { key } = pending.current;
      const result = await request<Omit<Seat, 'key'>>('activate', { code, key });
      const active = { key, seat: result.seat, capacity: result.capacity };
      current.current = active;
      pending.current = null;
      setSeat(active);
      setPhase('active');
      setNotice('');
    } catch (error) {
      if (error instanceof ClassroomRequestError && error.status === 401) pending.current = null;
      throw error;
    } finally { busy.current = false; }
  };

  const authorizeExport = async () => {
    const active = current.current;
    if (!active || releasing.current) return false;
    try {
      const { valid_until: until } = await request<{ valid_until: string }>('validate', { key: active.key });
      if (current.current !== active || releasing.current) return false;
      if (!(Date.parse(until) > Date.now())) {
        setNotice('The server did not confirm a current classroom lease.');
        return false;
      }
      setNotice('');
      return true;
    } catch (error) {
      if (current.current !== active || releasing.current) return false;
      if (error instanceof ClassroomRequestError && error.status === 401) {
        clear();
        setNotice('The classroom seat expired or was released. Sign in again to export.');
      } else {
        setNotice('Connect to the classroom service before exporting.');
      }
      return false;
    }
  };

  useEffect(() => {
    if (phase !== 'active') return;
    const timer = setInterval(() => { void authorizeExport(); }, 30_000);
    return () => clearInterval(timer);
  }, [phase]);

  const release = async () => {
    const active = current.current;
    if (!active || busy.current) return;
    busy.current = true;
    releasing.current = true;
    setPhase('releasing');
    setNotice('');
    try {
      await request('release', { key: active.key });
      clear();
    } catch {
      setNotice('Sign-out could not be confirmed. Retry when connected. The seat also releases when its lease expires.');
    } finally { busy.current = false; }
  };

  return <Context.Provider value={{ seat, phase, notice, activate, release, authorizeExport }}>
    {children}
  </Context.Provider>;
}

export function useClassroom() {
  const value = useContext(Context);
  if (!value) throw new Error('ClassroomProvider is required.');
  return value;
}
