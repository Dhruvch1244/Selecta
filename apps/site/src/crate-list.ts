/** The crates the page offers (their songs are in crates.ts, loaded only with the sound). */
export const CRATE_LIST = [
  { id: "house", name: "House", rpm: 100 / 3, titles: ["Warm Rolling", "Reese Run"] },
  { id: "techno", name: "Techno", rpm: 100 / 3, titles: ["Warehouse Rumble", "Acid Drone"] },
  { id: "garage", name: "Garage", rpm: 100 / 3, titles: ["Two Step", "Speed Woo"] },
  { id: "halftime", name: "Half-time", rpm: 100 / 3, titles: ["Slide 808", "Wobble Three"] },
  { id: "dnb", name: "Drum & bass", rpm: 45, titles: ["Liquid Forty-Five", "Foghorn"] },
  { id: "bhangra", name: "Bhangra", rpm: 100 / 3, titles: ["Dhol Chaal", "Desi 808"] },
  { id: "rave", name: "Rave", rpm: 100 / 3, titles: ["Hands Up", "Hoover Field"] },
  { id: "hard", name: "Hardstyle", rpm: 37.5, titles: ["Whole Field", "Reverse Bass"] },
] as const;
