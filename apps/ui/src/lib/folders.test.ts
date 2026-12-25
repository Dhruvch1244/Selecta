import { expect, test } from "vitest";
import { folderOf, foldersOf } from "./folders";

const songs = (dir: string, n: number) => Array.from({ length: n }, (_, i) => ({ path: `${dir}/${i}.mp3` }));

test("folders with enough songs are playlists, fullest first", () => {
  const lib = [...songs("/home/me/Music", 9), ...songs("/home/me/Music/Tech House", 6), ...songs("/home/me/Music/DnB", 20), ...songs("/home/me/Music/One Album", 2)];
  expect(foldersOf(lib)).toEqual([
    { name: "DnB", songs: 20 },
    { name: "Tech House", songs: 6 },
  ]);
});

test("Windows paths have folders too", () => {
  expect(folderOf({ path: "C:\\Music\\Big Room\\a.mp3" })).toBe("Big Room");
});
