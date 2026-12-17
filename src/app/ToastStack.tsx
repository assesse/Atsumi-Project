import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./ToastStack.css";

const ToastHost = createContext<HTMLDivElement | null>(null);

/** Keep interactive prompts separate from the shell's short-lived feedback timer. */
export function ToastStack({ children, feedback }: { children: ReactNode; feedback?: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return <ToastHost.Provider value={host}>
    {children}
    <div className="app-toast-stack">
      <div className="app-toast-actions" ref={setHost} />
      {feedback}
    </div>
  </ToastHost.Provider>;
}

export function ToastSlot({ children }: { children: ReactNode }) {
  const host = useContext(ToastHost);
  return host ? createPortal(children, host) : children;
}
