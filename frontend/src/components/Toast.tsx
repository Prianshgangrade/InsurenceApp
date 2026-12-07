import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

type Tone = "success" | "info" | "warning";
interface ToastItem {
  id: number;
  message: string;
  tone: Tone;
}
interface ToastApi {
  toast: (message: string, tone?: Tone) => void;
}

const ToastContext = createContext<ToastApi>({ toast: () => undefined });
export const useToast = (): ToastApi => useContext(ToastContext);

const TONE: Record<Tone, string> = {
  success: "bg-slate-900 text-white",
  info: "bg-slate-900 text-white",
  warning: "bg-amber-600 text-white",
};

/** Small, self-dismissing messages for quick feedback ("Copied", limits). Never carries sensitive values. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const timers = useRef(new Map<number, number>());

  const toast = useCallback((message: string, tone: Tone = "success") => {
    const id = next.current++;
    setItems((list) => [...list.slice(-2), { id, message, tone }]);
    timers.current.set(
      id,
      window.setTimeout(() => setItems((list) => list.filter((t) => t.id !== id)), 3200),
    );
  }, []);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((t) => window.clearTimeout(t));
  }, []);

  const value = useMemo(() => ({ toast }), [toast]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col items-end gap-2">
        {items.map((t) => (
          <div key={t.id} role="status" data-testid="toast" className={`animate-pop pointer-events-auto rounded-lg px-4 py-2 text-sm shadow-lg ${TONE[t.tone]}`}>
            {t.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
