import * as React from "react";
import type { AiConfig, LocalServer } from "@selecta/protocol";
import { Button } from "@/components/dsgn/button";
import { Input } from "@/components/dsgn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/dsgn/select";
import { api } from "@/lib/api";

/**
 * A model server on this computer: Ollama, LM Studio, llama.cpp, Jan, vLLM,
 * KoboldCpp (anything with an OpenAI-style API). Finds the running ones and
 * their installed models; an address can also be typed in. Nothing is sent
 * anywhere but that server.
 */
export function LocalAiPicker({ ai, setAi }: { ai: AiConfig; setAi: (patch: Partial<AiConfig>) => void }) {
  const [servers, setServers] = React.useState<LocalServer[] | null>(null);
  const [models, setModels] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [url, setUrl] = React.useState(ai.baseUrl);
  React.useEffect(() => setUrl(ai.baseUrl), [ai.baseUrl]);

  const find = React.useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const found = await api.localAiDetect();
      setServers(found);
      // One server running and nothing chosen yet: take it.
      const first = found[0];
      if (first && !ai.baseUrl) {
        setAi({ baseUrl: first.baseUrl, model: first.models[0] ?? "" });
        setModels(first.models);
      }
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }, [ai.baseUrl, setAi]);

  // Look once on mount ("Find again" is the user's to press after that).
  const looked = React.useRef(false);
  React.useEffect(() => {
    if (looked.current) return;
    looked.current = true;
    void find();
  }, [find]);

  React.useEffect(() => {
    if (!ai.baseUrl) return;
    const known = servers?.find((s) => s.baseUrl === ai.baseUrl);
    if (known) {
      setModels(known.models);
      return;
    }
    api.localAiModels(ai.baseUrl).then(setModels, () => setModels([]));
  }, [ai.baseUrl, servers]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {servers?.map((s) => (
          <Button key={s.baseUrl} size="xs" variant={s.baseUrl === ai.baseUrl ? "secondary" : "ghost"} onClick={() => setAi({ baseUrl: s.baseUrl, model: s.models.includes(ai.model) ? ai.model : (s.models[0] ?? "") })}>
            {s.name} · {s.models.length} model{s.models.length === 1 ? "" : "s"}
          </Button>
        ))}
        <Button size="xs" variant="soft" disabled={busy} onClick={() => void find()}>
          {busy ? "Looking…" : servers ? "Find again" : "Find local models"}
        </Button>
      </div>
      {servers && servers.length === 0 && (
        <p className="text-[11px] leading-snug text-muted-foreground">
          No model server is running on this computer. Install{" "}
          <LinkButton url="https://ollama.com/">Ollama</LinkButton> or <LinkButton url="https://lmstudio.ai/">LM Studio</LinkButton>, download a
          model (a 7-14B one such as Qwen 3, Gemma 3 or Llama 3.1 plans sets well), start it and press Find again.
        </p>
      )}
      <div className="flex items-center gap-2">
        <Input
          className="h-8 min-w-0 flex-1 font-mono text-[11px]"
          value={url}
          placeholder="http://127.0.0.1:11434/v1"
          aria-label="Local model server address"
          onChange={(e) => setUrl(e.target.value)}
          onBlur={() => url.trim() !== ai.baseUrl && setAi({ baseUrl: url.trim() })}
        />
        <Select value={models.includes(ai.model) ? ai.model : ""} onValueChange={(v) => setAi({ model: v })} disabled={!models.length}>
          <SelectTrigger className="h-8 w-44 text-xs" aria-label="Local model">
            <SelectValue placeholder={models.length ? "Pick a model" : "No models"} />
          </SelectTrigger>
          <SelectContent>
            {models.map((m) => (
              <SelectItem key={m} value={m}>
                {m}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {error && <p role="status" className="text-[11px] text-destructive">{error}</p>}
    </div>
  );
}

function LinkButton({ url, children }: { url: string; children: React.ReactNode }) {
  return (
    <button type="button" className="text-[var(--cyan)] underline-offset-2 hover:underline" onClick={() => void api.openLink(url).catch(() => {})}>
      {children}
    </button>
  );
}
