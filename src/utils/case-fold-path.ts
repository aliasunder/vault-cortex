import { toPlainSpaces } from "./to-plain-spaces.js"

const foldOnce = (text: string): string => text.toUpperCase().toLowerCase().normalize("NFD")

/** Repeats the map until the text stops changing, so every spelling of a name
 *  shares one key. One map is not always a fixed point: capital sharp s
 *  (U+1E9E) lowers to "ß", which only the next map expands to "ss". */
const foldToFixedPoint = (text: string): string => {
  const folded = foldOnce(text)

  if (folded === text) return text
  return foldToFixedPoint(folded)
}

/** Case- and Unicode-normalization-folds a path for comparison, so two
 *  spellings that name the same file on a case-insensitive filesystem
 *  (macOS/Windows bind mounts) compare equal. The upper-then-lower map folds
 *  the pairs a bare toLowerCase misses ("ς"/"σ", "ß"/"ss"). Folded values are
 *  for comparison only and never name a file on disk. The search index stores
 *  them as trash-entry keys, so a changed map would miss rows stored before the
 *  change. */
export const caseFoldPath = (path: string): string => {
  // - The map runs on decomposed text because NFC merges a combining iota
  //   subscript (U+0345) into its vowel. The iota the map makes from it would
  //   then land before the vowel's other marks in one spelling and after them
  //   in another, giving one name two keys.
  // - The final NFC gives every key one form.
  return foldToFixedPoint(path.normalize("NFD")).normalize("NFC")
}

/** The dotless i, the one character caseFoldPath joins with another ("i") that
 *  APFS keeps apart. Every character caseFoldPath changes was tried as a pair of
 *  file names on an APFS disk, and the letter-case tables of NTFS and ext4 keep
 *  "ı" and "i" apart as well. */
const DOTLESS_I = "ı"

/** Matches a character that renders as nothing, such as a zero-width space, a
 *  soft hyphen or the selector that makes a symbol an emoji. */
const INVISIBLE_CHARACTER_RE = /\p{Default_Ignorable_Code_Point}/gu

/** Matches the dots and spaces at the end of each name in a path. The lookbehind
 *  lets a match start only where such a run starts, so a long run inside a name
 *  can't make the match slow. */
const NAME_END_DOTS_AND_SPACES_RE = /(?<![. ])[. ]+(?=\/|$)/g

/** Folds a path so that two paths with equal results are one entry for Obsidian
 *  Sync or for some device it syncs to. Four differences are left out:
 *  - Letter case and the form of an accent, which a Mac's disk ignores. Windows
 *    and Android ignore letter case too.
 *  - A no-break space in place of a plain one. Obsidian Sync turns it into a
 *    plain one.
 *  - Invisible characters, which Android's shared storage ignores.
 *  - Dots and spaces at the end of a whole name ("Plan.md.", not "Plan .md"),
 *    which FAT drives and many Windows programs drop.
 *
 *  Use it to refuse or classify a name, where joining too much would reject two
 *  names every device can hold ("Sınır" and "Sinir"). caseFoldPath suits the
 *  protected-folder check, which joins "ı" and "i" as well and must not empty a
 *  name made of dots, and a search for candidates whose identity is checked
 *  next. */
export const foldPathAsAnyDevice = (path: string): string => {
  const visiblePath = toPlainSpaces(path).replace(INVISIBLE_CHARACTER_RE, "")
  const caseFoldedExceptDotlessI = visiblePath.split(DOTLESS_I).map(caseFoldPath).join(DOTLESS_I)
  return caseFoldedExceptDotlessI.replace(NAME_END_DOTS_AND_SPACES_RE, "")
}
