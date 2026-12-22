# Design: the "Night booth" voice

Selecta looks like the desk a DJ stands at: the waveforms at eye level, a
record either side, the mixer between them, and the night's plan along the
top. It is built on the [dsgn](https://github.com/dhruvch1244/design) token
system and component registry.

## Principles

1. **One workspace, no pages.** From the top: the set, every deck's waveform on
   one time axis, then deck, mixer, deck, and a dock that holds the library or
   the effects. Shut the dock (L or K) and the waveforms take its room. Nothing
   navigates away from the music. It fits 1100x680; under 840 px of height an
   open dock takes the decks' place.
2. **The hint bar.** Pointing at or dragging any control shows its name,
   live value and shortcut in a fixed strip along the bottom, instead of
   tooltips covering what you're adjusting. Every control registers a hint.
3. **Direct manipulation.** Knobs and faders drag vertically (Shift = fine),
   take the mouse wheel, reset on double-click, and support arrow, PageUp
   and Home keys. They are ARIA sliders, so screen readers get value text.
4. **Colour is information.** Deck A is always cyan, B pink, C violet and D
   amber: its waveform, platter, knob arcs, pads and place in the set. Amber is
   also the accent: selection, focus, the next move and the primary action.
   Red appears only for clipping, recording and errors.
5. **Two decks, one seam.** In the wave theatre A grows up from the middle line
   and B grows down, so the kicks of a mix visibly meet, or don't. Loops on C
   and D ride in thin lanes outside them.
6. **What moves is written by the frame loop.** Playheads, platters, meters,
   knobs, faders and counters are written straight to the DOM or a canvas by
   `lib/frame.ts`; React renders only when something is loaded, pressed or
   planned. Platters and fader caps move by transform, glows by opacity.
7. **Flat and round enough to hit.** Ink on near-black violet, 1 px rules, no
   bevels, `--radius-scale: 0.7`; pads and live buttons are big enough to hit
   in the dark. 12 px body text, tabular figures, sentence-case labels; the
   condensed display face is for deck letters and the next move.
8. **Motion is feedback, not decoration.** 80–150 ms state changes; panels
   never animate in; `prefers-reduced-motion` turns transitions off.
9. **Meters you can trust.** Peak and RMS with peak-hold, a latching clip
   LED, and DAW ballistics (instant attack, 20 dB/s fall, 1.5 s hold).

## Tokens

`apps/ui/src/styles/tokens.css` sets values on dsgn's existing token names
(raw → semantic → Tailwind `@theme`) and adds no new names, so every registry
component reskins without source edits. Dark and light palettes are both
defined; the light palette darkens the hues for AA contrast instead of just
swapping the ground.

| Role | Token | Dark | Light |
|---|---|---|---|
| App ground | `--void` | `#0b0910` | `#e6e1ea` |
| Panel | `--surface` | `#14111b` | `#f6f3f8` |
| Accent, deck D | `--warm` | `#f7a64d` | `#a85300` |
| Deck A | `--cyan` | `#2fdcec` | `#067687` |
| Deck B | `--magenta` | `#ff4b8b` | `#b81a56` |
| Deck C, phrases | `--violet` | `#a884ff` | `#5a38cc` |

Fonts (bundled locally, no network): Hanken Grotesk for UI text, Barlow Condensed for
display labels, and JetBrains Mono for readouts.

## Components

- From the dsgn registry (`apps/ui/src/components/dsgn/`, installed with
  `npx @dhruvchoudhary/dsgn add …`): button, context-menu, dropdown-menu,
  input, progress, tooltip, tabs, select, slider, scroll-area, toggle,
  switch, separator, table.
- Booth controls the registry doesn't have (`components/studio/`):
  TheatreCanvas, Platter, OverviewWave, Knob, Fader, Meter and HintBar. They
  are built the registry's way: CVA for variants, `cn()`, tokens only.
