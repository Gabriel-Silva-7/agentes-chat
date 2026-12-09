import type { ReactNode } from "react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AuthFrame } from "@/components/AuthLayout";

/** A plain line in the sign-in screen's calm look: opening, ended, or a load that failed. */
export function Said({
  title,
  lead,
  busy,
  children,
}: {
  title: string;
  lead?: string;
  busy?: boolean;
  children?: ReactNode;
}) {
  return (
    <AuthFrame languages={false}>
      <div className="auth__form">
        <header className="auth__ask">
          <AgentAvatar name="agentes.chat" size="lg" state={busy ? "writing" : undefined} />
          <div className="auth__bubble" key={title} aria-live="polite">
            <h1 className="auth__title">{title}</h1>
            {lead && <p className="auth__lead">{lead}</p>}
          </div>
        </header>
        {children && <div className="auth__step">{children}</div>}
      </div>
    </AuthFrame>
  );
}
