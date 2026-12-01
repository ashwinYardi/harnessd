// Preset options for Open Peeps, CC0 1.0 (Pablo Stanley), rendered by DiceBear (MIT).
// See packages/ui/THIRD_PARTY_NOTICES.md.
export const CHARACTERS = [
  {
    id: "peep-01",
    look: "woman",
    head: "bantuKnots",
    facialHair: null,
    skinColor: "694d3d",
    clothingColor: "ffcf77",
  },
  {
    id: "peep-02",
    look: "woman",
    head: "longCurly",
    facialHair: null,
    skinColor: "d08b5b",
    clothingColor: "9ddadb",
  },
  {
    id: "peep-03",
    look: "woman",
    head: "bun",
    facialHair: null,
    skinColor: "f2c5a5",
    clothingColor: "e78276",
  },
  {
    id: "peep-04",
    look: "woman",
    head: "mediumBangs",
    facialHair: null,
    skinColor: "edb98a",
    clothingColor: "8fa7df",
  },
  {
    id: "peep-05",
    look: "woman",
    head: "longAfro",
    facialHair: null,
    skinColor: "925a42",
    clothingColor: "e279c7",
  },
  {
    id: "peep-06",
    look: "woman",
    head: "grayBun",
    facialHair: null,
    skinColor: "ffdbb4",
    clothingColor: "78e185",
  },
  {
    id: "peep-07",
    look: "man",
    head: "flatTop",
    facialHair: "goatee1",
    skinColor: "694d3d",
    clothingColor: "8fa7df",
  },
  {
    id: "peep-08",
    look: "man",
    head: "short2",
    facialHair: "full2",
    skinColor: "edb98a",
    clothingColor: "9ddadb",
  },
  {
    id: "peep-09",
    look: "man",
    head: "pomp",
    facialHair: "moustache4",
    skinColor: "ffdbb4",
    clothingColor: "ffcf77",
  },
  {
    id: "peep-10",
    look: "man",
    head: "twists",
    facialHair: null,
    skinColor: "925a42",
    clothingColor: "78e185",
  },
  {
    id: "peep-11",
    look: "man",
    head: "grayShort",
    facialHair: "chin",
    skinColor: "d08b5b",
    clothingColor: "e78276",
  },
  {
    id: "peep-12",
    look: "man",
    head: "short4",
    facialHair: null,
    skinColor: "f2c5a5",
    clothingColor: "e279c7",
  },
] as const;

export function pickCharacter(
  ids: readonly string[],
  random = Math.random,
  excluded: readonly string[] = [],
): string {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const uses = (preset: (typeof CHARACTERS)[number]) => counts.get(preset.id) ?? 0;
  const candidates = CHARACTERS.filter((preset) => !excluded.includes(preset.id));
  const fewest = Math.min(...candidates.map(uses));
  let choices = candidates.filter((preset) => uses(preset) === fewest);
  if (fewest === 0) {
    const women = CHARACTERS.filter((preset) => preset.look === "woman");
    const men = CHARACTERS.filter((preset) => preset.look === "man");
    const difference =
      women.reduce((sum, preset) => sum + uses(preset), 0) -
      men.reduce((sum, preset) => sum + uses(preset), 0);
    const look =
      difference === 0 ? (random() < 0.5 ? "woman" : "man") : difference < 0 ? "woman" : "man";
    const preferred = choices.filter((preset) => preset.look === look);
    if (preferred.length > 0) choices = preferred;
  }
  const chosen = choices[Math.floor(random() * choices.length)];
  if (chosen === undefined) throw new RangeError("Random source must return a value in [0, 1)");
  return chosen.id;
}
