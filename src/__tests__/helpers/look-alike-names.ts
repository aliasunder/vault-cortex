/** Pairs of names that every disk the tests run on keeps apart, while Obsidian
 *  Sync or some device treats them as one. The characters are escaped, because
 *  the two names of a pair look the same in an editor. */

/** Pairs a note can have. A note's name ends in ".md", so none differs at its
 *  end. */
export const LOOK_ALIKE_NOTE_NAMES = [
  { label: "a no-break space", name: "Meeting notes.md", lookAlike: "Meeting\u00A0notes.md" },
  { label: "a narrow no-break space", name: "Meeting 9 AM.md", lookAlike: "Meeting 9\u202FAM.md" },
  { label: "a zero-width space", name: "Meeting.md", lookAlike: "Meet\u200Bing.md" },
  { label: "a soft hyphen", name: "Meeting.md", lookAlike: "Meet\u00ADing.md" },
  // U+FE0F asks for the emoji form of the symbol before it
  { label: "an emoji selector", name: "\u{1F5D3}\uFE0F Plan.md", lookAlike: "\u{1F5D3} Plan.md" },
] as const

/** Pairs a folder or a file without a fixed extension can have. */
export const LOOK_ALIKE_FOLDER_NAMES = [
  { label: "a no-break space", name: "Team Notes", lookAlike: "Team\u00A0Notes" },
  { label: "an emoji selector", name: "\u{1F5C4}\uFE0F Goals", lookAlike: "\u{1F5C4} Goals" },
  { label: "a dot at the end", name: "Acme Inc", lookAlike: "Acme Inc." },
  { label: "a space at the end", name: "04 - Work", lookAlike: "04 - Work " },
] as const
