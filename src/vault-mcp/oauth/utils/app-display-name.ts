/** Matches a run of spaces, line breaks and characters that show nothing
 *  (zero-width, text direction, blank letters, the blank Braille pattern, the
 *  placeholder for an embedded object). */
const SPACE_OR_INVISIBLE_RUN = /[\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\uFFFC]+/gu

/** An app's name with single spaces and no invisible character, which could make
 *  it read as another app's name. It is empty when no character of it shows. In a
 *  row of a page it has to stay on one line (the pages' `app-name` style), because a
 *  name that wraps could look like other rows. */
export const appNameToDisplayName = (appName: string): string => {
  return appName.replace(SPACE_OR_INVISIBLE_RUN, " ").trim()
}
