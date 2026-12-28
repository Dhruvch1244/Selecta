/** How to get past each system's front door. Words in backticks are typed in a terminal, and get a copy button. */
export interface Guide {
  title: string;
  steps: string[];
}
const FIRST_RUN = "Open Selecta, choose your music folder and type the set you want.";
/** One for every download, by its file's ending. */
export const GUIDES: Record<string, Guide> = {
  AppImage: {
    title: "Install it on Linux",
    steps: ["In a terminal, where you saved it, let it run: `chmod +x Selecta_*.AppImage`", "Start it: `./Selecta_*.AppImage` If it asks for FUSE: `./Selecta_*.AppImage --appimage-extract-and-run`", FIRST_RUN],
  },
  deb: { title: "Install it on Debian or Ubuntu", steps: ["In a terminal, where you saved it: `sudo apt install ./Selecta_*.deb`", "Selecta is now in your app menu.", FIRST_RUN] },
  rpm: { title: "Install it on Fedora", steps: ["In a terminal, where you saved it: `sudo dnf install ./Selecta-*.rpm`", "Selecta is now in your app menu.", FIRST_RUN] },
  exe: {
    title: "Install it on Windows",
    steps: ["Run the installer.", "The installer isn't signed yet, so Windows shows a blue warning. Press More info, then Run anyway.", FIRST_RUN],
  },
  dmg: {
    title: "Install it on a Mac",
    steps: [
      "Open the download, drag Selecta to Applications and open it once. macOS will refuse.",
      "In System Settings, Privacy & Security, scroll to Security and press Open Anyway. If it says Selecta is damaged: `xattr -cr /Applications/Selecta.app`",
      FIRST_RUN,
    ],
  },
};

/** For a visitor on a phone, until they press a download. */
export const ON_A_PHONE: Guide = {
  title: "It runs on your computer",
  steps: ["Open selecta.dhruvchoudhary.com on your laptop or desktop.", "Press your system's download. The steps for it show up here.", FIRST_RUN],
};

/** "Do this: `command`" as [words, is it a command]. */
export const pieces = (step: string): [string, boolean][] =>
  step
    .split("`")
    .map((t, i): [string, boolean] => [t, i % 2 === 1])
    .filter(([t]) => t.trim());
