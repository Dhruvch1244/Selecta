// The DJ styles, as the planner has them (crates/selecta-core/src/styles.rs).

import catalog from "@selecta/protocol/dj-styles.json";

export interface DjStyle {
  id: string;
  label: string;
  about: string;
}

export const DJ_STYLES: DjStyle[] = catalog;

export const styleOf = (id: string | null | undefined): DjStyle | undefined => DJ_STYLES.find((s) => s.id === id);
