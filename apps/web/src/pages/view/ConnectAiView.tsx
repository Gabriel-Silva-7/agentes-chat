import { type AccountLoginStart, ApiError } from "@agenteschat/client";
import { errorText, keyRefusal } from "@agenteschat/client/lib/errors";
import { PROVIDERS, type ProviderId, providerGuess } from "@agenteschat/client/lib/providers";
import { accountCodeAad, sealSecret } from "@agenteschat/client/lib/secret-box";
import type { ViewApi, ViewConnectAi, ViewSignInKind } from "@agenteschat/client/lib/surface-view";
import { Button, Field, Input, Segmented, Select } from "@agenteschat/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { navigateAway } from "@/lib/navigate";
import { Said } from "./Said";

/** While a plan's sign-in waits, how often the page asks the computer how it goes. */
const CHECK_MS = 2_000;

type Way = "plan" | "key";

/**
 * A `connect_ai` view (ADR 0187 §12): the person signs in with their Claude or ChatGPT plan, through the CLI on the
 * workspace's computer as the app's own dialog does, or adds the workspace's API key. Claude's code is sealed here to
 * the computer's key; a key goes to our server once, to be checked and sealed there. Neither enters the chat.
 */
export function ConnectAiView({
  api,
  orgId,
  onError,
}: {
  api: ViewApi;
  /** The workspace the sign-in's code is bound to, in the sealed box's AAD. */
  orgId: string;
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const page = useQuery({ queryKey: ["surface-view", "data", "connect-ai"], queryFn: api.connectAi, retry: false });
  const [done, setDone] = useState(false);
  const { error } = page;
  useEffect(() => {
    if (error) onError(error);
  }, [error, onError]);

  const data = page.data;
  if (!data) {
    if (!page.isError) return <Said title={t("surface.view.opening")} busy />;
    return (
      <Said title={t("surface.view.failed.title")}>
        <Button variant="primary" size="lg" block onClick={() => void page.refetch()}>
          {t("common.retry")}
        </Button>
      </Said>
    );
  }
  if (done) return <ConnectedSaid title={t("onboarding.celebrate.aiDoneAny")} data={data} />;
  return <ConnectAiForm api={api} orgId={orgId} data={data} onDone={() => setDone(true)} onError={onError} />;
}

/** The end of a connect page: what it connected, and the way back to the chat. */
export function ConnectedSaid({ title, data }: { title: string; data: { surface: string; backUrl: string } }) {
  const { t } = useTranslation();
  return (
    <Said title={title} lead={t("surface.view.connected.lead")}>
      {data.backUrl && data.surface ? (
        <Button variant="primary" size="lg" block onClick={() => navigateAway(data.backUrl)}>
          {t("surface.view.secret.back", { surface: data.surface })}
        </Button>
      ) : undefined}
    </Said>
  );
}

/** Ends the page on what says it ended (`view.gone`, a 409 of the page); anything else stays on the form. */
const pageEnded = (error: unknown) =>
  error instanceof ApiError && (error.code === "view.gone" || error.code === "view.opened");

function ConnectAiForm({
  api,
  orgId,
  data,
  onDone,
  onError,
}: {
  api: ViewApi;
  orgId: string;
  data: ViewConnectAi;
  onDone: () => void;
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const [way, setWay] = useState<Way>(data.what === "api_key" && data.canKey ? "key" : "plan");
  const lead = data.agents.length
    ? t("surface.view.connectAi.forAgents", { agents: data.agents.join(", ") })
    : t("surface.view.connectAi.lead");
  return (
    <Said title={t("connectAi.title.any")} lead={lead}>
      <div className="sv-secret">
        {data.canKey && (
          <Segmented<Way>
            value={way}
            onValueChange={setWay}
            label={t("surface.view.connectAi.way")}
            block
            options={[
              { value: "plan", label: t("surface.view.connectAi.plan") },
              { value: "key", label: t("connectAi.key.title") },
            ]}
          />
        )}
        {way === "plan" ? (
          <PlanSignIn api={api} orgId={orgId} data={data} onDone={onDone} onError={onError} />
        ) : (
          <KeyForm api={api} data={data} onDone={onDone} onError={onError} />
        )}
      </div>
    </Said>
  );
}

function PlanSignIn({
  api,
  orgId,
  data,
  onDone,
  onError,
}: {
  api: ViewApi;
  orgId: string;
  data: ViewConnectAi;
  onDone: () => void;
  onError: (error: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const [login, setLogin] = useState<AccountLoginStart | null>(null);
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const failed = useCallback(
    (error: unknown) => (pageEnded(error) ? onError(error) : setProblem(errorText(t, error, i18n.language))),
    [onError, t, i18n.language],
  );
  const begin = useMutation({
    meta: { silent: true },
    mutationFn: api.beginSignIn,
    onSuccess: (started) => {
      setProblem(null);
      setSent(false);
      setLogin(started);
    },
    onError: failed,
  });
  const send = useMutation({
    meta: { silent: true },
    gcTime: 0,
    mutationFn: async (typed: string) => {
      if (!login?.publicKey) return;
      await api.sendSignInCode(await sealSecret(login.publicKey, typed, accountCodeAad(login.loginId, orgId)));
    },
    onSuccess: () => {
      setCode("");
      setSent(true);
    },
    onError: failed,
  });
  const status = useQuery({
    queryKey: ["surface-view", "data", "sign-in", login?.loginId],
    queryFn: api.signInStatus,
    enabled: Boolean(login),
    retry: false,
    refetchInterval: (q) => (q.state.data && q.state.data.state !== "waiting" ? false : CHECK_MS),
  });
  const state = status.data?.state;
  useEffect(() => {
    if (state === "done") onDone();
    if (state === "failed" || state === "expired") setProblem(t("surface.view.connectAi.failed"));
  }, [state, onDone, t]);
  const statusError = status.error;
  useEffect(() => {
    if (statusError) failed(statusError);
  }, [statusError, failed]);

  if (!login || state === "failed" || state === "expired") {
    // Claude first, unless ChatGPT was the one offered.
    const kinds: ViewSignInKind[] = data.what === "chatgpt" ? ["codex", "claude_code"] : ["claude_code", "codex"];
    return (
      <>
        {problem && <p className="sv-secret__note">{problem}</p>}
        <div className="sv-secret__acts">
          {kinds.map((kind, i) => (
            <Button
              key={kind}
              variant={i === 0 ? "primary" : undefined}
              size="lg"
              block
              loading={begin.isPending && begin.variables === kind}
              disabled={begin.isPending}
              onClick={() => begin.mutate(kind)}
            >
              {t(
                kind === "codex" ? "agentPage.work.brain.add.open.codex" : "agentPage.work.brain.add.open.claude_code",
              )}
            </Button>
          ))}
        </div>
      </>
    );
  }
  const open = () => window.open(login.url, "_blank", "noopener");
  if (login.userCode) {
    return (
      <>
        <p className="sv-secret__note">{t("agentPage.work.brain.add.deviceCodeText")}</p>
        <p className="sv-connect__code tabular">{login.userCode}</p>
        <Button variant="primary" size="lg" block onClick={open}>
          {t("surface.view.connectAi.chatgptOpen")}
        </Button>
        <p className="sv-secret__note">{t("surface.view.connectAi.waiting")}</p>
      </>
    );
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return setProblem(t("surface.view.connectAi.codeEmpty"));
    setProblem(null);
    send.mutate(code.trim(), { onSettled: () => send.reset() });
  };
  return (
    <form className="sv-secret" onSubmit={submit} noValidate>
      <Button type="button" size="lg" block onClick={open}>
        {t("surface.view.connectAi.claudeOpen")}
      </Button>
      <Field label={t("agentPage.work.brain.add.stepTwo")} error={problem ?? undefined}>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={code}
          invalid={Boolean(problem)}
          disabled={send.isPending}
          onChange={(e) => setCode(e.target.value)}
        />
      </Field>
      <Button type="submit" variant="primary" size="lg" block loading={send.isPending}>
        {t("surface.view.secret.send")}
      </Button>
      {sent && <p className="sv-secret__note">{t("surface.view.connectAi.waiting")}</p>}
    </form>
  );
}

function KeyForm({
  api,
  data,
  onDone,
  onError,
}: {
  api: ViewApi;
  data: ViewConnectAi;
  onDone: () => void;
  onError: (error: unknown) => void;
}) {
  const { t, i18n } = useTranslation();
  const [provider, setProvider] = useState<ProviderId>(() => providerGuess(undefined, data.provider ?? undefined));
  const [apiKey, setApiKey] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    meta: { silent: true },
    gcTime: 0,
    mutationFn: api.saveKey,
    onSuccess: () => {
      setApiKey("");
      onDone();
    },
    onError: (error) => {
      if (pageEnded(error)) return onError(error);
      setProblem(keyRefusal(t, error)?.text ?? errorText(t, error, i18n.language));
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) return setProblem(t("surface.view.connectAi.keyEmpty"));
    setProblem(null);
    save.mutate({ provider, apiKey: apiKey.trim() }, { onSettled: () => save.reset() });
  };
  return (
    <form className="sv-secret" onSubmit={submit} noValidate>
      <Field label={t("surface.view.connectAi.provider")}>
        <Select<ProviderId>
          value={provider}
          onValueChange={setProvider}
          disabled={save.isPending}
          options={PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
        />
      </Field>
      <Field label={t("vault.kind.key")} error={problem ?? undefined}>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          invalid={Boolean(problem)}
          disabled={save.isPending}
          onChange={(e) => {
            setApiKey(e.target.value);
            setProvider((was) => providerGuess(e.target.value, was));
          }}
        />
      </Field>
      <p className="sv-secret__note">{t("surface.view.connectAi.keyNote")}</p>
      <Button type="submit" variant="primary" size="lg" block loading={save.isPending}>
        {t("surface.view.secret.save")}
      </Button>
    </form>
  );
}
