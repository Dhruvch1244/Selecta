import * as React from "react";
import type { UpdateInfo } from "@selecta/protocol";
import { Button } from "@/components/dsgn/button";
import { Switch } from "@/components/dsgn/switch";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";
import { Row, Section } from "./settings-dialog";

const LAST_CHECK = "selecta.update.lastCheck";
const DAY = 24 * 3600 * 1000;

/**
 * Optional update checks: off until the user turns them on. When on, GitHub
 * is asked once a day whether a newer release is published; "Check now"
 * asks once. Installing stays the user's: the release page has the files.
 */
export function UpdatesSection() {
  const settings = useApp((s) => s.settings);
  const { saveSettings } = useApp.getState();
  const [state, setState] = React.useState<{ busy: boolean; info?: UpdateInfo; error?: string }>({ busy: false });
  if (!settings) return null;
  const check = async () => {
    setState({ busy: true });
    try {
      const info = await api.updateCheck();
      localStorage.setItem(LAST_CHECK, String(Date.now()));
      setState({ busy: false, info });
    } catch (e) {
      setState({ busy: false, error: String(e instanceof Error ? e.message : e) });
    }
  };
  const info = state.info;
  return (
    <Section title="Updates">
      <Row label="Check for updates" hint="Once a day, ask GitHub whether a newer Selecta is published. Nothing about you or your music is sent.">
        <Switch checked={settings.checkUpdates ?? false} onCheckedChange={(v) => void saveSettings({ ...settings, checkUpdates: v })} aria-label="Check for updates" />
      </Row>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="secondary" disabled={state.busy} onClick={() => void check()}>
          {state.busy ? "Checking…" : "Check now"}
        </Button>
        {info && !info.newer && <span role="status" className="text-[11px] text-muted-foreground">Selecta {info.current} is the latest.</span>}
        {info?.newer && (
          <Button size="xs" variant="soft" onClick={() => void api.openLink(info.url)}>
            Get Selecta {info.latest}
          </Button>
        )}
        {state.error && <span role="status" className="text-[11px] text-destructive">{state.error}</span>}
      </div>
    </Section>
  );
}

/** Once a day, if the user turned checks on: the newer release, or null. */
export function useDailyUpdateCheck(): UpdateInfo | null {
  const on = useApp((s) => s.settings?.checkUpdates ?? false);
  const [info, setInfo] = React.useState<UpdateInfo | null>(null);
  React.useEffect(() => {
    if (!on) return;
    const last = Number(localStorage.getItem(LAST_CHECK) ?? 0);
    if (Date.now() - last < DAY) return;
    api
      .updateCheck()
      .then((i) => {
        localStorage.setItem(LAST_CHECK, String(Date.now()));
        if (i.newer) setInfo(i);
      })
      .catch(() => {});
  }, [on]);
  return info;
}
